import { ConflictError } from '../errors/conflict-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { addDaysIso, money, qty, todayIso } from '../supply/common.js';
import { AVAILABLE_SQL } from './common.js';

type Settings = { approvalDiscountPct: number; marginFloorPct: number };

async function settingsOf(tx: SqlExecutor, workspaceId: string): Promise<Settings> {
  const [row] = await tx.query<{ approvalDiscountPct: number; marginFloorPct: number }>(
    `SELECT approval_discount_pct::float AS "approvalDiscountPct", margin_floor_pct::float AS "marginFloorPct"
       FROM sls_desk_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  return row ?? { approvalDiscountPct: 20, marginFloorPct: 10 };
}

/** Recomputes discount and margin gates on a draft order. Approved orders stay approved until lines change. */
export async function refreshOrderControls(tx: SqlExecutor, workspaceId: string, orderId: string): Promise<void> {
  const settings = await settingsOf(tx, workspaceId);
  const lines = await tx.query<{ discountPct: number; netAmount: number; quantity: number; cost: number }>(
    `SELECT l.discount_pct::float AS "discountPct", l.net_amount::float AS "netAmount", l.quantity::float AS quantity,
            coalesce(i.average_cost, i.standard_cost, 0)::float AS cost
       FROM sls_order_lines l
       LEFT JOIN scm_items i ON i.id = l.item_id
      WHERE l.order_id = $1`,
    [orderId],
  );
  const reasons: string[] = [];
  const maxDiscount = lines.reduce((max, line) => Math.max(max, line.discountPct), 0);
  if (maxDiscount > settings.approvalDiscountPct) {
    reasons.push(`Discount ${maxDiscount}% is above the ${settings.approvalDiscountPct}% desk limit`);
  }
  const revenue = lines.reduce((sum, line) => sum + line.netAmount, 0);
  const cost = lines.reduce((sum, line) => sum + line.cost * line.quantity, 0);
  if (revenue > 0 && cost > 0) {
    const marginPct = ((revenue - cost) / revenue) * 100;
    if (marginPct < settings.marginFloorPct) {
      reasons.push(`Margin ${Math.round(marginPct)}% is below the ${settings.marginFloorPct}% floor`);
    }
  }
  const [order] = await tx.query<{ approvalStatus: string }>(
    `SELECT approval_status AS "approvalStatus" FROM sls_orders WHERE id = $1`,
    [orderId],
  );
  const next = reasons.length === 0 ? 'not_required' : order?.approvalStatus === 'approved' ? 'approved' : 'pending';
  await tx.query(
    `UPDATE sls_orders SET approval_status = $2, approval_reasons = $3::jsonb, updated_at = now() WHERE id = $1`,
    [orderId, next, JSON.stringify(reasons)],
  );
}

/** Confirmation stops while a commercial hold or an undecided approval is open. */
export async function assertOrderDeskReady(tx: SqlExecutor, orderId: string): Promise<void> {
  const [order] = await tx.query<{ holdStatus: string; holdReason: string | null; approvalStatus: string; approvalReasons: string[] }>(
    `SELECT hold_status AS "holdStatus", hold_reason AS "holdReason", approval_status AS "approvalStatus",
            approval_reasons AS "approvalReasons"
       FROM sls_orders WHERE id = $1`,
    [orderId],
  );
  if (!order) return;
  if (order.holdStatus === 'held') {
    throw new ConflictError('SLS_ORDER_HELD', order.holdReason ?? 'This order is on commercial hold');
  }
  if (order.approvalStatus === 'pending' || order.approvalStatus === 'rejected') {
    throw new ConflictError('SLS_ORDER_APPROVAL', 'This order needs desk approval before it can be confirmed', {
      reasons: order.approvalReasons,
      approvalStatus: order.approvalStatus,
    });
  }
}

/**
 * Stamps the order promise date from available-to-promise: free stock, then inbound receipts, then lead time.
 * The order date is the latest line date, and never earlier than a shipping promise already on the order.
 */
export async function stampOrderPromise(tx: SqlExecutor, workspaceId: string, orderId: string): Promise<string | null> {
  const [order] = await tx.query<{ warehouseId: string; promisedDate: string | null }>(
    `SELECT warehouse_id AS "warehouseId", promised_date::text AS "promisedDate" FROM sls_orders WHERE id = $1 AND workspace_id = $2`,
    [orderId, workspaceId],
  );
  if (!order) return null;
  const lines = await tx.query<{ itemId: string | null; quantity: number; leadTimeDays: number | null }>(
    `SELECT l.item_id AS "itemId", l.quantity::float AS quantity, i.lead_time_days AS "leadTimeDays"
       FROM sls_order_lines l LEFT JOIN scm_items i ON i.id = l.item_id
      WHERE l.order_id = $1`,
    [orderId],
  );
  let latest = todayIso();
  for (const line of lines) {
    if (!line.itemId || line.quantity <= 0) continue;
    const date = await promiseDateFor(tx, workspaceId, line.itemId, line.quantity, order.warehouseId, line.leadTimeDays);
    if (date > latest) latest = date;
  }
  const promised = order.promisedDate && order.promisedDate > latest ? order.promisedDate : latest;
  await tx.query(`UPDATE sls_orders SET promised_date = $2, updated_at = now() WHERE id = $1`, [orderId, promised]);
  return promised;
}

async function promiseDateFor(
  tx: SqlExecutor,
  workspaceId: string,
  itemId: string,
  quantity: number,
  warehouseId: string,
  leadTimeDays: number | null,
): Promise<string> {
  const [stock] = await tx.query<{ available: number }>(`SELECT ${AVAILABLE_SQL('$1', '$2')}::float AS available`, [itemId, warehouseId]);
  let remaining = Math.max(quantity - (stock?.available ?? 0), 0);
  if (remaining <= 0) return todayIso();
  const inbound = await tx.query<{ qty: number; expected: string | null }>(
    `SELECT greatest(pl.quantity * pl.conversion_factor - pl.received_qty, 0)::float AS qty,
            p.expected_delivery_date::text AS expected
       FROM scm_po_lines pl
       JOIN scm_purchase_orders p ON p.id = pl.po_id
      WHERE pl.item_id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL
        AND p.status IN ('sent','confirmed','partially_received')
        AND p.delivery_warehouse_id = $3
        AND greatest(pl.quantity * pl.conversion_factor - pl.received_qty, 0) > 0
      ORDER BY p.expected_delivery_date NULLS LAST`,
    [itemId, workspaceId, warehouseId],
  );
  let promiseDate = todayIso();
  for (const row of inbound) {
    remaining -= row.qty;
    if (row.expected) promiseDate = row.expected;
    if (remaining <= 0) return promiseDate;
  }
  return addDaysIso(todayIso(), leadTimeDays ?? 14);
}

/** Applies a live promotion code to every matching draft line and stores the code on the order. */
export async function applyPromotionCode(tx: SqlExecutor, workspaceId: string, orderId: string, code: string): Promise<void> {
  const [promo] = await tx.query<{
    id: string; kind: 'percent' | 'amount' | 'bogo'; value: number; minQty: number; minAmount: number; itemId: string | null;
  }>(
    `SELECT id, kind, value::float AS value, min_qty::float AS "minQty", min_amount::float AS "minAmount", item_id AS "itemId"
       FROM sls_promotions
      WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL AND is_active
        AND (starts_on IS NULL OR starts_on <= current_date)
        AND (ends_on IS NULL OR ends_on >= current_date)`,
    [workspaceId, code.trim()],
  );
  if (!promo) throw new ConflictError('SLS_PROMO_INVALID', 'That promotion code is not active');

  const lines = await tx.query<{ id: string; itemId: string | null; quantity: number; unitPrice: number; discountPct: number; taxRate: number }>(
    `SELECT id, item_id AS "itemId", quantity::float AS quantity, unit_price::float AS "unitPrice",
            discount_pct::float AS "discountPct", tax_rate::float AS "taxRate"
       FROM sls_order_lines WHERE order_id = $1`,
    [orderId],
  );
  const matched = lines.filter((line) => !promo.itemId || line.itemId === promo.itemId);
  const qtyTotal = matched.reduce((sum, line) => sum + line.quantity, 0);
  const amount = matched.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  if (qtyTotal + 1e-9 < promo.minQty) throw new ConflictError('SLS_PROMO_MIN_QTY', `This promotion needs at least ${qty(promo.minQty)} units`);
  if (amount + 1e-9 < promo.minAmount) throw new ConflictError('SLS_PROMO_MIN_AMOUNT', 'This order is below the promotion minimum');

  for (const line of matched) {
    let discount = line.discountPct;
    if (promo.kind === 'percent') discount = Math.max(discount, promo.value);
    if (promo.kind === 'bogo' && line.quantity >= 2) discount = Math.max(discount, 50);
    if (promo.kind === 'amount' && line.unitPrice > 0) {
      const off = Math.min(100, (promo.value / line.unitPrice) * 100);
      discount = Math.max(discount, off);
    }
    const gross = money(qty(line.quantity) * line.unitPrice);
    const net = money(gross * (1 - discount / 100));
    const tax = money(net * (line.taxRate / 100));
    await tx.query(
      `UPDATE sls_order_lines SET discount_pct = $2, net_amount = $3, tax_amount = $4 WHERE id = $1`,
      [line.id, discount, net, tax],
    );
  }

  const [totals] = await tx.query<{ subtotal: number; discount: number; tax: number }>(
    `SELECT coalesce(sum(net_amount), 0)::float AS subtotal,
            coalesce(sum(quantity * unit_price - net_amount), 0)::float AS discount,
            coalesce(sum(tax_amount), 0)::float AS tax
       FROM sls_order_lines WHERE order_id = $1`,
    [orderId],
  );
  await tx.query(
    `UPDATE sls_orders
        SET promotion_id = $2, promotion_code = $3,
            subtotal = $4, discount_total = $5, tax_total = $6, total = $7::numeric + freight_amount + surcharge_amount, updated_at = now()
      WHERE id = $1`,
    [orderId, promo.id, code.trim().toUpperCase(), totals?.subtotal ?? 0, totals?.discount ?? 0, totals?.tax ?? 0, money((totals?.subtotal ?? 0) + (totals?.tax ?? 0))],
  );
}
