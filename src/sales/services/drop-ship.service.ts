import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess } from '../../supply/access.js';
import { money, nextNumber, qty, SUPPLY_SLUGS } from '../../supply/common.js';
import { auditOf } from '../../supply/context.js';
import { poBody, type PurchaseOrderService } from '../../supply/services/po.service.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import type { SalesStock } from '../stock.js';
import { DROP_SHIP_ORDERED_SQL, FULFILLMENT, type OrdersService, refreshOrderStatus } from './orders.service.js';

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const dropShipOrderBody = z.object({
  lineIds: z.array(uuid).min(1).max(300).optional(),
  /** Purchase price per sales order line id, in the vendor's currency; defaults to the last price paid. */
  unitPrices: z.record(z.string(), z.coerce.number().min(0).max(1e12)).optional(),
  expectedDate: z.string().regex(ISO_DATE).nullable().optional(),
  notes: text(2000),
  submit: z.boolean().default(true),
});
export const dropShipmentBody = z.object({
  poId: uuid,
  lines: z.array(z.object({ orderLineId: uuid, quantity: z.coerce.number().min(0).max(1e9) })).max(300).optional(),
  shipDate: z.string().regex(ISO_DATE).nullable().optional(),
  carrier: text(120),
  trackingNo: text(120),
  notes: text(2000),
});
export const vendorLookupQuery = z.object({ q: z.string().trim().max(200).optional(), itemId: uuid.optional() });
export const fulfillmentBody = z.object({
  fulfillment: z.enum(FULFILLMENT),
  vendorId: uuid.nullable().optional(),
});

type OrderRow = { id: string; number: string; status: string; warehouseId: string; companyId: string; customerName: string; shipTo: string | null;
  customerPo: string | null; requestedDate: string | null; currency: string; closedShort: boolean };

/**
 * Drop shipping: a vendor ships an order line straight to the customer. The purchase order goes through the normal
 * Supply approval and budget path but never reaches a warehouse — no reservation, no goods receipt, no stock movement.
 * The vendor's shipment is recorded on the sales order and becomes a delivery (cost = what the PO line costs).
 */
export class DropShipService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly stock: SalesStock,
    private readonly orders: OrdersService,
    private readonly purchaseOrders: PurchaseOrderService | null,
  ) {}

  /** Approved vendors a drop-ship line can be bought from; `itemId` puts the item's preferred vendor first. */
  async vendors(actor: Actor, workspaceId: string, query: { q?: string; itemId?: string }) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      return tx.query(
        `SELECT v.id, v.code, v.name, v.email, (v.id = i.preferred_vendor_id) AS preferred
           FROM scm_vendors v LEFT JOIN scm_items i ON i.id = $3::uuid AND i.workspace_id = v.workspace_id
          WHERE v.workspace_id = $1 AND v.deleted_at IS NULL AND v.status = 'active'
            AND ($2::text IS NULL OR v.name ILIKE '%' || $2 || '%' OR v.code ILIKE '%' || $2 || '%')
          ORDER BY (v.id = i.preferred_vendor_id) DESC NULLS LAST, v.name LIMIT 50`,
        [workspaceId, query.q || null, query.itemId ?? null],
      );
    });
  }

  /** Raises one purchase order per vendor for drop-ship lines not yet on a purchase order. */
  async createPurchaseOrders(actor: Actor, workspaceId: string, orderId: string, body: z.infer<typeof dropShipOrderBody>) {
    const pos = this.requirePurchasing();
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, SUPPLY_SLUGS.purchaseOrders, AccessLevel.WRITE, 'Raising a drop-ship purchase order needs access to purchase orders');
      const order = await this.lock(tx, workspaceId, orderId);
      if (order.status !== 'confirmed') throw new ConflictError('SLS_ORDER_STATE', `Confirm the order before buying for it (it is ${order.status})`);
      const lines = await tx.query<{ id: string; lineNo: number; itemId: string; sku: string; description: string; vendorId: string; vendorStatus: string;
        vendorName: string; open: number; lastPrice: number | null; uomId: string }>(
        `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.stock_uom_id AS "uomId", l.description, l.drop_ship_vendor_id AS "vendorId",
                v.status AS "vendorStatus", v.name AS "vendorName",
                (l.quantity - l.delivered_qty - ${DROP_SHIP_ORDERED_SQL('l')})::float AS open,
                coalesce((SELECT pl.unit_price FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
                           WHERE pl.item_id = l.item_id AND p.vendor_id = l.drop_ship_vendor_id AND p.status NOT IN ('cancelled','rejected','draft')
                           ORDER BY p.order_date DESC, p.created_at DESC LIMIT 1),
                         i.last_purchase_price, nullif(i.standard_cost, 0))::float AS "lastPrice"
           FROM sls_order_lines l JOIN scm_items i ON i.id = l.item_id JOIN scm_vendors v ON v.id = l.drop_ship_vendor_id
          WHERE l.order_id = $1 AND l.fulfillment = 'drop_ship'
          ORDER BY l.line_no
          FOR UPDATE OF l`,
        [orderId],
      );
      const wanted = body.lineIds ? new Set(body.lineIds) : null;
      if (wanted) {
        for (const lineId of wanted) if (!lines.some((l) => l.id === lineId)) throw new ValidationError({ lineIds: 'Not a drop-ship line of this order' });
      }
      const todo = lines.filter((l) => (!wanted || wanted.has(l.id)) && l.open > 1e-9);
      if (todo.length === 0) throw new ConflictError('SLS_NOTHING_TO_ORDER', 'Every drop-ship line is already on a purchase order');
      const inactive = todo.find((l) => l.vendorStatus !== 'active');
      if (inactive) throw new ConflictError('VENDOR_NOT_ACTIVE', `${inactive.vendorName} is not an approved vendor; pick another vendor for ${inactive.sku}`);

      const byVendor = new Map<string, typeof todo>();
      for (const l of todo) byVendor.set(l.vendorId, [...(byVendor.get(l.vendorId) ?? []), l]);
      const created: { id: string; number: string; status: string; vendorName: string }[] = [];
      for (const [vendorId, group] of byVendor) {
        const input = poBody.parse({
          vendorId,
          expectedDeliveryDate: body.expectedDate ?? order.requestedDate ?? null,
          deliveryWarehouseId: order.warehouseId,
          deliveryAddress: [`DROP SHIP to ${order.customerName}`, order.shipTo].filter(Boolean).join('\n'),
          notes: [
            `Drop shipment for sales order ${order.number}${order.customerPo ? ` (customer PO ${order.customerPo})` : ''}. Ship directly to the customer address; do not deliver to our warehouse.`,
            body.notes,
          ].filter(Boolean).join('\n'),
          submit: false,
          lines: group.map((l) => ({
            itemId: l.itemId,
            description: l.description,
            quantity: qty(l.open),
            uomId: l.uomId,
            unitPrice: body.unitPrices?.[l.id] ?? l.lastPrice ?? 0,
          })),
        });
        const po = await pos.createTx(tx, scope, input);
        await tx.query(`UPDATE scm_purchase_orders SET drop_ship_order_id = $2 WHERE id = $1`, [po.id, order.id]);
        await tx.query(
          `UPDATE scm_po_lines pl SET sales_order_line_id = u.line_id
             FROM unnest($2::int[], $3::uuid[]) AS u(line_no, line_id) WHERE pl.po_id = $1 AND pl.line_no = u.line_no`,
          [po.id, group.map((_, i) => i + 1), group.map((l) => l.id)],
        );
        let status = 'draft';
        if (body.submit) status = (await pos.submitTx(tx, scope, po.id)).status;
        created.push({ id: po.id, number: po.number, status, vendorName: group[0]!.vendorName });
      }
      await slsAudit(tx, scope, 'sls_order', order.id, 'drop_ship_ordered', { purchaseOrders: created.map((c) => c.number) }, order.number);
      return { purchaseOrders: created, order: await this.orders.loadOrder(tx, scope, order.id) };
    });
  }

  /**
   * Records what the vendor shipped to the customer on a drop-ship PO: a shipped delivery note without any stock
   * movement, the order lines marked delivered at the PO cost, and the PO lines marked received for vendor-bill matching.
   */
  async recordShipment(actor: Actor, workspaceId: string, orderId: string, body: z.infer<typeof dropShipmentBody>) {
    const pos = this.requirePurchasing();
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries, [S.orders]);
      const order = await this.lock(tx, workspaceId, orderId);
      if (order.status !== 'confirmed') throw new ConflictError('SLS_ORDER_STATE', `A ${order.status} order cannot be shipped`);
      const poRows = await tx.query<{ id: string; number: string; status: string; exchangeRate: number }>(
        `SELECT id, number, status, exchange_rate::float AS "exchangeRate" FROM scm_purchase_orders
          WHERE id = $1 AND workspace_id = $2 AND drop_ship_order_id = $3 AND deleted_at IS NULL FOR UPDATE`,
        [body.poId, workspaceId, orderId],
      );
      const po = poRows[0];
      if (!po) throw new NotFoundError('Drop-ship purchase order', body.poId);
      if (!['approved', 'sent', 'confirmed', 'partially_received'].includes(po.status)) {
        throw new ConflictError('PO_STATE', `${po.number} is ${po.status.replace(/_/g, ' ')}; only an approved, open purchase order can ship`);
      }
      const poLines = await tx.query<{ id: string; orderLineId: string; itemId: string; sku: string; factor: number; outstanding: number; lineLeft: number;
        unitCost: number }>(
        `SELECT pl.id, pl.sales_order_line_id AS "orderLineId", pl.item_id AS "itemId", i.sku, pl.conversion_factor::float AS factor,
                ((pl.quantity - pl.received_qty) * pl.conversion_factor)::float AS outstanding,
                (ol.quantity - ol.delivered_qty)::float AS "lineLeft",
                (pl.unit_price * (1 - pl.discount_pct / 100) / nullif(pl.conversion_factor, 0))::float AS "unitCost"
           FROM scm_po_lines pl JOIN sls_order_lines ol ON ol.id = pl.sales_order_line_id JOIN scm_items i ON i.id = pl.item_id
          WHERE pl.po_id = $1 AND pl.status NOT IN ('cancelled','closed') ORDER BY pl.line_no
          FOR UPDATE OF pl, ol`,
        [po.id],
      );
      const byLine = new Map(poLines.map((l) => [l.orderLineId, l]));
      const picks: { line: (typeof poLines)[number]; quantity: number }[] = [];
      if (body.lines) {
        for (const [i, input] of body.lines.entries()) {
          if (input.quantity <= 0) continue;
          const line = byLine.get(input.orderLineId);
          if (!line) throw new ValidationError({ [`lines.${i}.orderLineId`]: `Not a line of ${po.number}` });
          const left = Math.min(line.outstanding, line.lineLeft);
          if (input.quantity > left + 1e-9) throw new ValidationError({ [`lines.${i}.quantity`]: `Only ${qty(Math.max(left, 0))} of ${line.sku} is left to ship on ${po.number}` });
          picks.push({ line, quantity: qty(input.quantity) });
        }
      } else {
        for (const line of poLines) {
          const left = qty(Math.min(line.outstanding, line.lineLeft));
          if (left > 0) picks.push({ line, quantity: left });
        }
      }
      if (picks.length === 0) throw new ConflictError('SLS_NOTHING_TO_SHIP', `Nothing is left to ship on ${po.number}`);

      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_delivery', { ...SLS_PREFIXES, ...scope.settings.prefixes });
      const values = picks.map((p) => money(p.quantity * (p.line.unitCost ?? 0) * (po.exchangeRate || 1)));
      const total = money(values.reduce((s, v) => s + v, 0));
      await tx.query(
        `INSERT INTO sls_deliveries (id, organization_id, workspace_id, number, order_id, warehouse_id, status, ship_date, carrier, tracking_no, notes,
                                     currency, cogs_value, shipped_at, shipped_by, drop_ship, po_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,'shipped',coalesce($7::date, current_date),$8,$9,$10,$11,$12,now(),$13,true,$14,$13)`,
        [id, scope.organizationId, workspaceId, number, order.id, order.warehouseId, body.shipDate ?? null, body.carrier ?? null, body.trackingNo ?? null,
          body.notes ?? null, order.currency, total, scope.actor.userId, po.id],
      );
      for (const [i, pick] of picks.entries()) {
        const value = values[i] ?? 0;
        await tx.query(
          `INSERT INTO sls_delivery_lines (id, delivery_id, workspace_id, order_line_id, item_id, quantity, unit_cost, value) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), id, workspaceId, pick.line.orderLineId, pick.line.itemId, pick.quantity, pick.quantity > 0 ? value / pick.quantity : 0, value],
        );
        await tx.query(`UPDATE sls_order_lines SET delivered_qty = delivered_qty + $2, cogs_value = cogs_value + $3 WHERE id = $1`,
          [pick.line.orderLineId, pick.quantity, value]);
        const purchased = pick.quantity / (pick.line.factor || 1);
        await tx.query(`UPDATE scm_po_lines SET received_qty = received_qty + $2, accepted_qty = accepted_qty + $2 WHERE id = $1`, [pick.line.id, purchased]);
      }
      await pos.refreshStatus(tx, po.id);
      await tx.query(`INSERT INTO scm_po_events (id, po_id, actor_type, actor_id, event, note) VALUES ($1,$2,'user',$3,'shipped',$4)`,
        [randomUUID(), po.id, scope.actor.userId, `Shipped to the customer on ${number}${body.trackingNo ? ` · tracking ${body.trackingNo}` : ''}`]);
      await auditOf(tx, scope, 'purchase_order', po.id, 'drop_shipped', { deliveryId: id, orderId: order.id }, po.number);
      await refreshOrderStatus(tx, order.id);
      await slsAudit(tx, scope, 'sls_delivery', id, 'drop_shipped', { poId: po.id, cogs: total }, number);
      return { deliveryId: id, number, order: await this.orders.loadOrder(tx, scope, order.id) };
    });
  }

  /** Switches a line between shipping from stock and drop shipping, before anything was shipped or bought for it. */
  async setFulfillment(actor: Actor, workspaceId: string, orderId: string, lineId: string, body: z.infer<typeof fulfillmentBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, orderId);
      if (!['draft', 'confirmed'].includes(order.status)) throw new ConflictError('SLS_ORDER_STATE', `A ${order.status} order cannot change how it ships`);
      const rows = await tx.query<{ id: string; lineNo: number; fulfillment: string; vendorId: string | null; itemId: string | null; sku: string | null; itemType: string | null;
        preferredVendorId: string | null; quantity: number; delivered: number; onPo: number; inDraft: number }>(
        `SELECT l.id, l.line_no AS "lineNo", l.fulfillment, l.drop_ship_vendor_id AS "vendorId", l.item_id AS "itemId", i.sku, i.item_type AS "itemType",
                i.preferred_vendor_id AS "preferredVendorId", l.quantity::float AS quantity, l.delivered_qty::float AS delivered,
                ${DROP_SHIP_ORDERED_SQL('l')}::float AS "onPo",
                coalesce((SELECT sum(dl.quantity) FROM sls_delivery_lines dl JOIN sls_deliveries d ON d.id = dl.delivery_id
                           WHERE dl.order_line_id = l.id AND d.status = 'draft'), 0)::float AS "inDraft"
           FROM sls_order_lines l LEFT JOIN scm_items i ON i.id = l.item_id
          WHERE l.id = $1 AND l.order_id = $2 FOR UPDATE OF l`,
        [lineId, orderId],
      );
      const line = rows[0];
      if (!line) throw new NotFoundError('Order line', lineId);
      if (!line.itemId || line.itemType === 'service') throw new ValidationError({ fulfillment: 'Only stocked items can be drop shipped' });
      if (line.delivered > 0 || line.inDraft > 0) throw new ConflictError('SLS_LINE_SHIPPING', 'Part of this line already shipped or is on a delivery; it can no longer switch');
      if (line.onPo > 0) throw new ConflictError('SLS_DROP_SHIP_OPEN', 'This line is on a drop-ship purchase order; cancel that purchase order first');

      let vendorId: string | null = null;
      if (body.fulfillment === 'drop_ship') {
        vendorId = body.vendorId ?? line.vendorId ?? line.preferredVendorId;
        if (!vendorId) throw new ValidationError({ vendorId: `Choose the vendor who ships ${line.sku ?? 'this item'}` });
        const vendor = await tx.query<{ name: string; status: string }>(`SELECT name, status FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [vendorId, workspaceId]);
        if (!vendor[0]) throw new ValidationError({ vendorId: 'Unknown vendor' });
        if (vendor[0].status !== 'active') throw new ValidationError({ vendorId: `${vendor[0].name} is not an approved vendor` });
      }
      if (line.fulfillment === body.fulfillment && line.vendorId === vendorId) return this.orders.loadOrder(tx, scope, orderId);

      let released = 0;
      let reserved = 0;
      if (order.status === 'confirmed' && body.fulfillment === 'drop_ship') {
        released = await this.stock.release(tx, scope, [line.id], `Line ${line.lineNo} of ${order.number} switched to drop ship`);
      }
      await tx.query(`UPDATE sls_order_lines SET fulfillment = $2, drop_ship_vendor_id = $3 WHERE id = $1`, [line.id, body.fulfillment, vendorId]);
      if (order.status === 'confirmed' && body.fulfillment === 'stock') {
        const got = await this.stock.reserve(tx, scope, order, [{ lineId: line.id, itemId: line.itemId, quantity: qty(line.quantity - line.delivered) }]);
        reserved = got.get(line.id) ?? 0;
      }
      await tx.query(`UPDATE sls_orders SET updated_at = now() WHERE id = $1`, [orderId]);
      await slsAudit(tx, scope, 'sls_order', orderId, 'fulfillment_changed', { lineId, fulfillment: body.fulfillment, vendorId, released, reserved }, order.number);
      return this.orders.loadOrder(tx, scope, orderId);
    });
  }

  private requirePurchasing(): PurchaseOrderService {
    if (!this.purchaseOrders) throw new ConflictError('SLS_PURCHASING_OFF', 'Purchasing is not available in this workspace');
    return this.purchaseOrders;
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<OrderRow> {
    const rows = await tx.query<OrderRow>(
      `SELECT o.id, o.number, o.status, o.warehouse_id AS "warehouseId", o.company_id AS "companyId", c.name AS "customerName", o.ship_to AS "shipTo",
              o.customer_po AS "customerPo", o.requested_date::text AS "requestedDate", o.currency, o.closed_short AS "closedShort"
         FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id
        WHERE o.id = $1 AND o.workspace_id = $2 FOR UPDATE OF o`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Sales order', id);
    return rows[0];
  }
}

