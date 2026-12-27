import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { AVAILABLE_SQL, EXPOSURE_SQL, ISO_DATE, priceLine, RETURNED_SQL, SLS_PREFIXES, SLS_SLUGS as S, slsAudit, totals } from '../common.js';
import { assertOrderDeskReady, refreshOrderControls, stampOrderPromise } from '../desk-controls.js';
import type { SalesStock } from '../stock.js';
import { creditCheck } from './customers.service.js';
import { PRICE_TIERS_SQL } from './pricing.service.js';

const STATUSES = ['draft', 'confirmed', 'completed', 'cancelled'] as const;
export const FULFILLMENT = ['stock', 'drop_ship'] as const;
type Status = (typeof STATUSES)[number];

const date = z.string().regex(ISO_DATE);
const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const lineInput = z.object({
  itemId: z.string().uuid().nullable().optional(),
  description: z.string().trim().max(500).optional(),
  quantity: z.coerce.number().gt(0).max(1e9),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  taxRate: z.coerce.number().min(0).max(100).nullable().optional(),
  fulfillment: z.enum(FULFILLMENT).default('stock'),
  dropShipVendorId: z.string().uuid().nullable().optional(),
});
export const orderBody = z.object({
  companyId: z.string().uuid(),
  contactId: z.string().uuid().nullable().optional(),
  warehouseId: z.string().uuid(),
  customerPo: text(120),
  orderDate: date.optional(),
  requestedDate: date.nullable().optional(),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).optional(),
  shipTo: text(1000),
  billTo: text(1000),
  notes: text(4000),
  priority: z.coerce.number().int().min(0).max(3).optional(),
  lines: z.array(lineInput).min(1).max(300),
  confirm: z.boolean().default(false),
  overrideCredit: z.boolean().default(false),
});
export const orderPatch = orderBody.omit({ confirm: true, overrideCredit: true }).partial();
export const cancelOrderBody = z.object({
  reason: z.enum(['price', 'lead_time', 'competitor', 'customer_request', 'duplicate', 'other']).optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
export const orderListQuery = z.object({
  status: z.enum([...STATUSES, 'open', 'to_deliver', 'to_invoice', 'backorder', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const fromQuoteBody = z.object({
  quoteId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  requestedDate: date.nullable().optional(),
  customerPo: text(120),
  confirm: z.boolean().default(false),
  overrideCredit: z.boolean().default(false),
});
export const lookupQuery = z.object({
  q: z.string().trim().max(200).optional(),
  warehouseId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
});
export const confirmBody = z.object({ overrideCredit: z.boolean().default(false) });

type OrderRow = { id: string; number: string; status: Status; warehouseId: string; companyId: string };
type LineInput = z.infer<typeof lineInput>;

/** Invoiced quantity of an order line across invoices that still count (not void, not deleted). */
export const INVOICED_SQL = (line: string) => `coalesce((SELECT sum(il.quantity) FROM sls_invoice_lines il JOIN crm_invoices v ON v.id = il.invoice_id
  WHERE il.order_line_id = ${line}.id AND v.status <> 'void' AND v.deleted_at IS NULL), 0)`;
/** Stock still held for an order line by its active reservations. */
export const RESERVED_SQL = (line: string) => `coalesce((SELECT sum(r.quantity - r.fulfilled_qty - r.released_qty) FROM scm_reservations r
  WHERE r.source_type = 'sales_order' AND r.source_id = ${line}.id AND r.status IN ('active','partially_fulfilled')), 0)`;
/**
 * A line that moves warehouse stock: an item that is not a service, fulfilled from stock.
 * Drop-ship lines are delivered by the vendor; anything else counts as delivered on confirmation.
 */
export const STOCK_LINE_SQL = (line: string) =>
  `(${line}.fulfillment = 'stock' AND EXISTS (SELECT 1 FROM scm_items si WHERE si.id = ${line}.item_id AND si.item_type <> 'service'))`;
/** Quantity of an order line on drop-ship purchase order lines that still count (not cancelled). */
export const DROP_SHIP_ORDERED_SQL = (line: string) => `coalesce((SELECT sum(pl.quantity * pl.conversion_factor) FROM scm_po_lines pl
  JOIN scm_purchase_orders pp ON pp.id = pl.po_id
  WHERE pl.sales_order_line_id = ${line}.id AND pp.status NOT IN ('cancelled','rejected') AND pl.status <> 'cancelled'
    AND pp.deleted_at IS NULL), 0)`;

const ADDRESS_SQL = (id: string) => `(SELECT nullif(concat_ws(', ', nullif(a.line1,''), nullif(a.line2,''), nullif(a.city,''), nullif(a.region,''),
  nullif(a.postal_code,''), nullif(a.country_code,'')), '') FROM crm_addresses a WHERE a.id = ${id} AND a.deleted_at IS NULL)`;

/** Quantity a line still has to reach: what was ordered, or what was delivered once the order is closed short. */
export const TARGET_SQL = (line: string, order: string) => `CASE WHEN ${order}.closed_short THEN ${line}.delivered_qty ELSE ${line}.quantity END`;

/**
 * Completes a confirmed order once every line is delivered and invoiced in full,
 * and reopens a completed one when a voided invoice leaves something to bill.
 */
export async function refreshOrderStatus(tx: SqlExecutor, orderId: string): Promise<void> {
  await tx.query(
    `UPDATE sls_orders o
        SET status = CASE WHEN x.done THEN 'completed' ELSE 'confirmed' END,
            completed_at = CASE WHEN x.done THEN now() ELSE NULL END,
            updated_at = now()
       FROM (SELECT bool_and(l.delivered_qty >= ${TARGET_SQL('l', 'oo')} AND ${INVOICED_SQL('l')} >= ${TARGET_SQL('l', 'oo')}) AS done
               FROM sls_order_lines l JOIN sls_orders oo ON oo.id = l.order_id WHERE l.order_id = $1) x
      WHERE o.id = $1 AND ((o.status = 'confirmed' AND x.done) OR (o.status = 'completed' AND NOT x.done))`,
    [orderId],
  );
}

/** Sales orders: customers, priced lines, stock reservations, and the hand-off to delivery and billing. */
export class OrdersService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly stock: SalesStock,
  ) {}

  // ---- lookups

  async customers(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const p = new Params([workspaceId]);
      const where = ['c.workspace_id = $1', 'c.deleted_at IS NULL', 'c.archived_at IS NULL'];
      if (query.q) where.push(`(c.name ILIKE ${p.add(contains(query.q))} OR c.legal_name ILIKE ${p.add(contains(query.q))})`);
      return tx.query(
        `SELECT c.id, c.name, c.legal_name AS "legalName", c.email, c.lifecycle_status AS "lifecycleStatus",
                c.tax_registration_number AS "taxNumber",
                ${ADDRESS_SQL('c.shipping_address_id')} AS "shipTo", ${ADDRESS_SQL('c.billing_address_id')} AS "billTo",
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v
                           WHERE v.company_id = c.id AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS outstanding,
                t.credit_limit::float AS "creditLimit", coalesce(t.credit_hold, false) AS "creditHold", t.hold_reason AS "holdReason",
                t.payment_terms_days AS "paymentTermsDays", pl.name AS "priceListName",
                CASE WHEN t.credit_limit IS NOT NULL THEN ${EXPOSURE_SQL('c.id')} END::float AS exposure
           FROM crm_companies c LEFT JOIN sls_customer_terms t ON t.company_id = c.id
           LEFT JOIN sls_price_lists pl ON pl.id = t.price_list_id AND pl.deleted_at IS NULL
          WHERE ${where.join(' AND ')}
          ORDER BY (c.lifecycle_status = 'customer') DESC, c.name LIMIT 50`,
        p.values,
      );
    });
  }

  async contacts(actor: Actor, workspaceId: string, companyId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      return tx.query(
        `SELECT id, trim(concat_ws(' ', first_name, last_name)) AS name, email, job_title AS "jobTitle"
           FROM crm_contacts WHERE workspace_id = $1 AND company_id = $2 AND deleted_at IS NULL AND archived_at IS NULL
          ORDER BY first_name, last_name LIMIT 100`,
        [workspaceId, companyId],
      );
    });
  }

  /**
   * Sellable items with a suggested price and free stock. Price comes from the customer's price list, else the default
   * list (with quantity-break `tiers`), else a CRM product with the same SKU, else the last price sold.
   */
  async items(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const p = new Params([workspaceId, query.warehouseId ?? null, query.companyId ?? null]);
      const where = ['i.workspace_id = $1', 'i.deleted_at IS NULL', 'i.is_active', `i.item_type <> 'asset'`];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(i.name ILIKE ${t} OR i.sku ILIKE ${t})`);
      }
      return tx.query(
        `SELECT i.id, i.sku, i.name, i.item_type AS "itemType", u.code AS uom, i.tax_rate::float AS "taxRate",
                coalesce((pr.tiers -> 0 ->> 'unitPrice')::numeric, crm.price, sold.price)::float AS "unitPrice",
                coalesce((pr.tiers -> 0 ->> 'discountPct')::numeric, 0)::float AS "discountPct",
                CASE WHEN pr.list_id IS NOT NULL THEN CASE WHEN pr.customer_list THEN 'customer_list' ELSE 'default_list' END
                     WHEN crm.price IS NOT NULL THEN 'product' WHEN sold.price IS NOT NULL THEN 'last_sold' END AS "priceSource",
                pr.list_name AS "priceListName", coalesce(pr.tiers, '[]'::json) AS tiers,
                i.standard_cost::float AS "standardCost", i.average_cost::float AS "averageCost",
                ${AVAILABLE_SQL('i.id', '$2')}::float AS available
           FROM scm_items i LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
           LEFT JOIN ${PRICE_TIERS_SQL('$1', 'i.id', '$3')} pr ON true
           LEFT JOIN LATERAL (SELECT cp.unit_price AS price FROM crm_products cp WHERE cp.workspace_id = $1 AND cp.deleted_at IS NULL AND cp.active
                                 AND lower(cp.sku) = lower(i.sku) ORDER BY cp.updated_at DESC LIMIT 1) crm ON true
           LEFT JOIN LATERAL (SELECT l.unit_price AS price FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
                               WHERE l.item_id = i.id AND o.status <> 'cancelled' ORDER BY o.created_at DESC, l.line_no LIMIT 1) sold ON true
          WHERE ${where.join(' AND ')}
          ORDER BY i.name LIMIT 50`,
        p.values,
      );
    });
  }

  async warehouses(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.dashboard);
      return tx.query(
        `SELECT id, code, name, city, is_default AS "isDefault" FROM scm_warehouses
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY is_default DESC, name`,
        [workspaceId],
      );
    });
  }

  /** CRM quotes that can become a sales order: have a company, are not rejected and were not converted yet. */
  async quotes(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const p = new Params([workspaceId]);
      const where = [`q.workspace_id = $1`, `q.deleted_at IS NULL`, `q.status NOT IN ('rejected','superseded')`, `q.company_id IS NOT NULL`,
        `NOT EXISTS (SELECT 1 FROM sls_orders o WHERE o.quote_id = q.id AND o.status <> 'cancelled')`];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(q.name ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      return tx.query(
        `SELECT q.id, q.name, q.status, q.subtotal::float AS subtotal, q.currency, q.valid_until::text AS "validUntil",
                c.id AS "companyId", c.name AS "companyName",
                (SELECT count(*)::int FROM crm_quote_lines l WHERE l.quote_id = q.id) AS "lineCount"
           FROM crm_quotes q JOIN crm_companies c ON c.id = q.company_id
          WHERE ${where.join(' AND ')}
          ORDER BY (q.status = 'accepted') DESC, q.updated_at DESC LIMIT 50`,
        p.values,
      );
    });
  }

  // ---- reads

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1'];
      const status = query.status ?? 'open';
      if (status === 'open') where.push(`o.status IN ('draft','confirmed')`);
      else if (status === 'to_deliver') {
        where.push(`o.status = 'confirmed' AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND l.delivered_qty < l.quantity)`);
      } else if (status === 'to_invoice') {
        where.push(`o.status IN ('confirmed','completed') AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND l.delivered_qty > ${INVOICED_SQL('l')})`);
      } else if (status === 'backorder') {
        where.push(`o.status = 'confirmed' AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND ${STOCK_LINE_SQL('l')}
                      AND l.quantity - l.delivered_qty > ${RESERVED_SQL('l')})`);
      } else if (status !== 'all') where.push(`o.status = ${p.add(status)}`);
      if (query.companyId) where.push(`o.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(o.number ILIKE ${t} OR c.name ILIKE ${t} OR o.customer_po ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query(
        `SELECT o.id, o.number, o.status, o.priority, o.closed_short AS "closedShort", o.company_id AS "companyId", c.name AS "customerName", o.customer_po AS "customerPo",
                o.order_date::text AS "orderDate", o.requested_date::text AS "requestedDate", o.currency,
                o.total::float AS total, w.name AS "warehouseName", o.quote_id IS NOT NULL AS "fromQuote",
                x.ordered::float AS ordered, x.delivered::float AS delivered, x.invoiced::float AS invoiced, x.short::float AS short,
                x.drop_ship::int AS "dropShipLines",
                (o.status = 'confirmed' AND o.requested_date < current_date AND x.delivered < x.ordered) AS late,
                o.created_at AS "createdAt"
           FROM sls_orders o
           JOIN crm_companies c ON c.id = o.company_id
           JOIN scm_warehouses w ON w.id = o.warehouse_id
           CROSS JOIN LATERAL (
             SELECT sum(l.quantity) AS ordered, sum(least(l.delivered_qty, l.quantity)) AS delivered,
                    sum(least(${INVOICED_SQL('l')}, l.quantity)) AS invoiced,
                    sum(CASE WHEN o.status = 'confirmed' AND ${STOCK_LINE_SQL('l')}
                             THEN greatest(l.quantity - l.delivered_qty - ${RESERVED_SQL('l')}, 0) ELSE 0 END) AS short,
                    count(*) FILTER (WHERE l.fulfillment = 'drop_ship') AS drop_ship
               FROM sls_order_lines l WHERE l.order_id = o.id) x
          WHERE ${clause}
          ORDER BY (o.status IN ('completed','cancelled')), o.requested_date NULLS LAST, o.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { currency: scope.settings.baseCurrency, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async order(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      return this.loadOrder(tx, scope, id);
    });
  }

  async loadOrder(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { companyId: string; warehouseId: string }>(
      `SELECT o.id, o.number, o.status, o.priority, o.company_id AS "companyId", c.name AS "customerName", c.email AS "customerEmail",
              c.tax_registration_number AS "customerTaxNumber", o.contact_id AS "contactId",
              trim(concat_ws(' ', ct.first_name, ct.last_name)) AS "contactName",
              o.quote_id AS "quoteId", q.name AS "quoteName", o.deal_id AS "dealId",
              o.warehouse_id AS "warehouseId", w.name AS "warehouseName", o.customer_po AS "customerPo",
              o.order_date::text AS "orderDate", o.requested_date::text AS "requestedDate", o.payment_terms_days AS "paymentTermsDays",
              o.currency, o.subtotal::float AS subtotal, o.discount_total::float AS "discountTotal", o.tax_total::float AS "taxTotal",
              o.total::float AS total, o.ship_to AS "shipTo", o.bill_to AS "billTo", o.notes, o.closed_short AS "closedShort",
              o.confirmed_at AS "confirmedAt", o.completed_at AS "completedAt", o.cancelled_at AS "cancelledAt",
              o.hold_status AS "holdStatus", o.hold_reason AS "holdReason", o.approval_status AS "approvalStatus",
              o.approval_reasons AS "approvalReasons", o.promotion_code AS "promotionCode", o.freight_amount::float AS "freightAmount",
              o.promised_date::text AS "promisedDate", o.contract_id AS "contractId", o.shipping_method_id AS "shippingMethodId",
              o.surcharge_amount::float AS "surchargeAmount", o.incoterm, o.cancel_reason AS "cancelReason", o.ship_to_id AS "shipToId",
              o.created_at AS "createdAt", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName",
              coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v
                         WHERE v.company_id = o.company_id AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS "customerOutstanding"
         FROM sls_orders o
         JOIN crm_companies c ON c.id = o.company_id
         JOIN scm_warehouses w ON w.id = o.warehouse_id
         LEFT JOIN crm_contacts ct ON ct.id = o.contact_id
         LEFT JOIN crm_quotes q ON q.id = o.quote_id
         LEFT JOIN core_users cu ON cu.id = o.created_by
        WHERE o.id = $1 AND o.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const order = rows[0];
    if (!order) throw new NotFoundError('Sales order', id);
    const lines = await tx.query<{
      itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number; taxRate: number;
      deliveredQty: number; invoicedQty: number; netAmount: number; cogsValue: number; stock: boolean;
      fulfillment: 'stock' | 'drop_ship'; dropShipVendorId: string | null;
    }>(
      `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.name AS "itemName", i.item_type AS "itemType", u.code AS uom,
              l.description, l.customer_sku AS "customerSku", l.quantity::float AS quantity, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct",
              l.tax_rate::float AS "taxRate", l.net_amount::float AS "netAmount", l.tax_amount::float AS "taxAmount",
              l.delivered_qty::float AS "deliveredQty", l.cogs_value::float AS "cogsValue",
              ${INVOICED_SQL('l')}::float AS "invoicedQty", ${RESERVED_SQL('l')}::float AS "reservedQty", ${RETURNED_SQL('l')}::float AS "returnedQty",
              ${STOCK_LINE_SQL('l')} AS stock, l.fulfillment, l.drop_ship_vendor_id AS "dropShipVendorId", dv.name AS "dropShipVendorName",
              CASE WHEN l.fulfillment = 'drop_ship' THEN ${DROP_SHIP_ORDERED_SQL('l')} END::float AS "dropShipOrderedQty",
              (SELECT pl.po_id FROM scm_po_lines pl JOIN scm_purchase_orders pp ON pp.id = pl.po_id
                WHERE pl.sales_order_line_id = l.id AND pp.status NOT IN ('cancelled','rejected') AND pl.status <> 'cancelled' AND pp.deleted_at IS NULL
                ORDER BY pp.created_at DESC LIMIT 1) AS "dropShipPoId",
              ${AVAILABLE_SQL('l.item_id', '$2')}::float AS "freeQty"
         FROM sls_order_lines l
         LEFT JOIN scm_items i ON i.id = l.item_id
         LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
         LEFT JOIN scm_vendors dv ON dv.id = l.drop_ship_vendor_id
        WHERE l.order_id = $1 ORDER BY l.line_no`,
      [id, order.warehouseId],
    );
    const deliveries = await tx.query(
      `SELECT d.id, d.number, d.status, d.ship_date::text AS "shipDate", d.carrier, d.tracking_no AS "trackingNo",
              d.drop_ship AS "dropShip", d.po_id AS "poId",
              d.cogs_value::float AS "cogsValue", (SELECT sum(dl.quantity)::float FROM sls_delivery_lines dl WHERE dl.delivery_id = d.id) AS quantity,
              d.created_at AS "createdAt"
         FROM sls_deliveries d WHERE d.order_id = $1 ORDER BY d.created_at`,
      [id],
    );
    const invoices = await tx.query(
      `SELECT v.id, v.invoice_number AS number, v.status, v.amount::float AS amount, v.amount_paid::float AS "amountPaid",
              v.issued_on::text AS "issuedOn", v.due_on::text AS "dueOn", v.created_at AS "createdAt"
         FROM crm_invoices v WHERE v.sales_order_id = $1 AND v.deleted_at IS NULL ORDER BY v.created_at`,
      [id],
    );
    const returns = await tx.query(
      `SELECT r.id, r.number, r.status, r.reason, r.total::float AS total, r.created_at AS "createdAt"
         FROM sls_returns r WHERE r.order_id = $1 ORDER BY r.created_at`,
      [id],
    );
    const purchaseOrders = await tx.query(
      `SELECT p.id, p.number, p.status, v.name AS "vendorName", p.expected_delivery_date::text AS "expectedDate", p.created_at AS "createdAt",
              (SELECT sum(pl.quantity)::float FROM scm_po_lines pl WHERE pl.po_id = p.id AND pl.status <> 'cancelled') AS quantity,
              (SELECT sum(pl.received_qty)::float FROM scm_po_lines pl WHERE pl.po_id = p.id AND pl.status <> 'cancelled') AS "shippedQty"
         FROM scm_purchase_orders p JOIN scm_vendors v ON v.id = p.vendor_id
        WHERE p.drop_ship_order_id = $1 AND p.deleted_at IS NULL ORDER BY p.created_at`,
      [id],
    );
    const credit = order.status === 'draft' ? await creditCheck(tx, order.companyId, Number(order.total ?? 0)) : null;
    const canSeeCost = this.access.canSeeCost(scope);
    const deliveredNet = lines.reduce((s, l) => s + (l.quantity > 0 ? (l.netAmount * Math.min(l.deliveredQty, l.quantity)) / l.quantity : 0), 0);
    const cogs = lines.reduce((s, l) => s + l.cogsValue, 0);
    return {
      ...order,
      lines: lines.map((l) => (canSeeCost ? l : { ...l, cogsValue: null })),
      deliveries,
      invoices,
      returns,
      purchaseOrders,
      credit,
      margin: canSeeCost && cogs > 0 ? { revenue: money(deliveredNet), cogs: money(cogs), margin: money(deliveredNet - cogs) } : null,
    };
  }

  // ---- writes

  async createOrder(actor: Actor, workspaceId: string, body: z.infer<typeof orderBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders, [S.customers]);
      const id = await this.insertOrder(tx, scope, body, {});
      if (body.confirm) await this.confirmIn(tx, scope, id, body.overrideCredit);
      return this.loadOrder(tx, scope, id);
    });
  }

  /** Builds a draft order from a CRM quote; quote lines map to Supply items by matching CRM product SKU. */
  async fromQuote(actor: Actor, workspaceId: string, body: z.infer<typeof fromQuoteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders, [S.customers]);
      const quotes = await tx.query<{ id: string; name: string; status: string; companyId: string | null; contactId: string | null; dealId: string | null; notes: string | null }>(
        `SELECT id, name, status, company_id AS "companyId", contact_id AS "contactId", deal_id AS "dealId", notes
           FROM crm_quotes WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [body.quoteId, workspaceId],
      );
      const quote = quotes[0];
      if (!quote) throw new NotFoundError('Quote', body.quoteId);
      if (quote.status === 'rejected' || quote.status === 'superseded') throw new ConflictError('SLS_QUOTE_REJECTED', `A ${quote.status} quote cannot become an order`);
      if (!quote.companyId) throw new ValidationError({ quoteId: 'Link the quote to a company first' });
      const used = await tx.query<{ number: string }>(`SELECT number FROM sls_orders WHERE quote_id = $1 AND status <> 'cancelled' LIMIT 1`, [quote.id]);
      if (used[0]) throw new ConflictError('SLS_QUOTE_CONVERTED', `This quote is already on ${used[0].number}`);
      const lines = await tx.query<{ itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number; taxRate: number }>(
        `SELECT (SELECT i.id FROM scm_items i WHERE i.workspace_id = $2 AND i.deleted_at IS NULL AND lower(i.sku) = lower(p.sku) LIMIT 1) AS "itemId",
                l.description, l.quantity::float AS quantity, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct",
                q.tax_rate::float AS "taxRate"
           FROM crm_quote_lines l JOIN crm_quotes q ON q.id = l.quote_id LEFT JOIN crm_products p ON p.id = l.product_id
          WHERE l.quote_id = $1 AND l.selected ORDER BY l.sort_order, l.created_at`,
        [quote.id, workspaceId],
      );
      if (lines.length === 0) throw new ValidationError({ quoteId: 'This quote has no lines' });
      const id = await this.insertOrder(tx, scope, {
        companyId: quote.companyId,
        contactId: quote.contactId,
        warehouseId: body.warehouseId,
        customerPo: body.customerPo ?? null,
        requestedDate: body.requestedDate ?? null,
        notes: quote.notes,
        lines: lines.map((l) => ({
          itemId: l.itemId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountPct: l.discountPct,
          taxRate: l.taxRate > 0 ? l.taxRate : null, fulfillment: 'stock' as const,
        })),
        confirm: false,
        overrideCredit: false,
      }, { quoteId: quote.id, dealId: quote.dealId });
      if (body.confirm) await this.confirmIn(tx, scope, id, body.overrideCredit);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async insertOrder(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof orderBody>, link: { quoteId?: string; dealId?: string | null }) {
    const company = await this.company(tx, scope.workspaceId, body.companyId);
    await this.warehouse(tx, scope.workspaceId, body.warehouseId);
    if (body.contactId) await this.contact(tx, scope.workspaceId, body.companyId, body.contactId);
    const lines = await this.resolveLines(tx, scope.workspaceId, body.lines);
    const t = totals(lines);
    const [terms] = await tx.query<{ days: number | null }>(`SELECT payment_terms_days AS days FROM sls_customer_terms WHERE company_id = $1`, [body.companyId]);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'sls_order', { ...SLS_PREFIXES, ...scope.settings.prefixes });
    await tx.query(
      `INSERT INTO sls_orders (id, organization_id, workspace_id, number, company_id, contact_id, quote_id, deal_id, warehouse_id,
                               customer_po, order_date, requested_date, payment_terms_days, currency, subtotal, discount_total, tax_total,
                               total, ship_to, bill_to, notes, owner_user_id, created_by, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::date, current_date),$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22,$23)`,
      [
        id, scope.organizationId, scope.workspaceId, number, body.companyId, body.contactId ?? null, link.quoteId ?? null, link.dealId ?? null,
        body.warehouseId, body.customerPo ?? null, body.orderDate ?? null, body.requestedDate ?? null, body.paymentTermsDays ?? terms?.days ?? 30,
        scope.settings.baseCurrency.toUpperCase(), t.subtotal, t.discount, t.tax, t.total,
        body.shipTo ?? company.shipTo, body.billTo ?? company.billTo, body.notes ?? null, scope.actor.userId, body.priority ?? 0,
      ],
    );
    await this.writeLines(tx, scope.workspaceId, id, body.companyId, lines);
    await refreshOrderControls(tx, scope.workspaceId, id);
    await slsAudit(tx, scope, 'sls_order', id, 'created', { total: t.total, quoteId: link.quoteId ?? null }, number);
    return id;
  }

  async updateOrder(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof orderPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft', 'confirmed'], 'be edited');
      const structural = body.companyId !== undefined || body.warehouseId !== undefined || body.lines !== undefined || body.contactId !== undefined;
      if (structural && order.status !== 'draft') {
        throw new ConflictError('SLS_ORDER_LOCKED', 'Customer, warehouse and lines can only change while the order is a draft');
      }
      const sets: string[] = [];
      const p = new Params([id]);
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.companyId !== undefined) {
        await this.company(tx, workspaceId, body.companyId);
        set('company_id', body.companyId);
      }
      if (body.contactId !== undefined) {
        if (body.contactId) await this.contact(tx, workspaceId, body.companyId ?? order.companyId, body.contactId);
        set('contact_id', body.contactId);
      }
      if (body.warehouseId !== undefined) {
        await this.warehouse(tx, workspaceId, body.warehouseId);
        set('warehouse_id', body.warehouseId);
      }
      if (body.customerPo !== undefined) set('customer_po', body.customerPo);
      if (body.orderDate !== undefined) set('order_date', body.orderDate);
      if (body.requestedDate !== undefined) set('requested_date', body.requestedDate);
      if (body.paymentTermsDays !== undefined) set('payment_terms_days', body.paymentTermsDays);
      if (body.shipTo !== undefined) set('ship_to', body.shipTo);
      if (body.billTo !== undefined) set('bill_to', body.billTo);
      if (body.notes !== undefined) set('notes', body.notes);
      if (body.priority !== undefined) set('priority', body.priority);
      if (body.lines) {
        const lines = await this.resolveLines(tx, workspaceId, body.lines);
        const t = totals(lines);
        set('subtotal', t.subtotal);
        set('discount_total', t.discount);
        set('tax_total', t.tax);
        set('total', t.total);
        sets[sets.length - 1] = `total = $${p.values.length}::numeric + freight_amount + surcharge_amount`;
        await tx.query(`DELETE FROM sls_order_lines WHERE order_id = $1`, [id]);
        await this.writeLines(tx, workspaceId, id, body.companyId ?? order.companyId, lines);
      }
      if (sets.length) await tx.query(`UPDATE sls_orders SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      if (body.lines) {
        await tx.query(`UPDATE sls_orders SET approval_status = 'not_required' WHERE id = $1 AND approval_status = 'approved'`, [id]);
        await refreshOrderControls(tx, workspaceId, id);
      }
      await slsAudit(tx, scope, 'sls_order', id, 'updated', { fields: Object.keys(body) }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  async deleteOrder(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft'], 'be deleted');
      await tx.query(`DELETE FROM sls_orders WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_order', id, 'deleted', {}, order.number);
      return { id, deleted: true };
    });
  }

  async confirm(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof confirmBody> = { overrideCredit: false }) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders, [S.customers]);
      await this.confirmIn(tx, scope, id, body.overrideCredit);
      return this.loadOrder(tx, scope, id);
    });
  }

  /**
   * Confirms a draft: non-stock lines count as delivered, stock lines reserve what is free now.
   * A customer on credit hold or pushed over its limit blocks confirmation unless someone who manages
   * customer credit overrides it.
   */
  private async confirmIn(tx: SqlExecutor, scope: SupplyScope, id: string, overrideCredit = false) {
    const order = await this.lock(tx, scope.workspaceId, id);
    this.expect(order, ['draft'], 'be confirmed');
    await refreshOrderControls(tx, scope.workspaceId, id);
    await assertOrderDeskReady(tx, id);
    const [{ total } = { total: 0 }] = await tx.query<{ total: number }>(`SELECT total::float AS total FROM sls_orders WHERE id = $1`, [id]);
    const [floor] = await tx.query<{ min: number }>(`SELECT coalesce(min_order_amount, 0)::float AS min FROM sls_desk_settings WHERE workspace_id = $1`, [scope.workspaceId]);
    if ((floor?.min ?? 0) > 0 && total + 0.005 < (floor?.min ?? 0)) {
      throw new ConflictError('SLS_ORDER_MINIMUM', `This order is below the minimum of ${floor?.min}`);
    }
    const credit = await creditCheck(tx, order.companyId, total);
    if (credit.blocked) {
      if (!overrideCredit) throw new ConflictError('SLS_CREDIT_BLOCK', credit.reason ?? 'Credit check failed', { credit });
      this.access.require(scope, S.customers, AccessLevel.UPDATE, 'Only someone who manages customer credit can override a credit block');
      await slsAudit(tx, scope, 'sls_order', id, 'credit_override', { ...credit }, order.number);
    }
    await tx.query(
      `UPDATE sls_order_lines l SET delivered_qty = l.quantity WHERE l.order_id = $1 AND l.fulfillment = 'stock' AND NOT ${STOCK_LINE_SQL('l')}`,
      [id],
    );
    await stampOrderPromise(tx, scope.workspaceId, id);
    await tx.query(`UPDATE sls_orders SET status = 'confirmed', confirmed_at = now(), updated_at = now() WHERE id = $1`, [id]);
    const reserved = await this.reserveOpen(tx, scope, { ...order, status: 'confirmed' });
    await slsAudit(tx, scope, 'sls_order', id, 'confirmed', { reserved }, order.number);
  }

  /** Tops up reservations for whatever is still undelivered and not yet held. */
  async reserve(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['confirmed'], 'reserve stock');
      const reserved = await this.reserveOpen(tx, scope, order);
      await slsAudit(tx, scope, 'sls_order', id, 'reserved', { reserved }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async reserveOpen(tx: SqlExecutor, scope: SupplyScope, order: OrderRow) {
    const lines = await tx.query<{ id: string; itemId: string; open: number }>(
      `SELECT l.id, l.item_id AS "itemId", (l.quantity - l.delivered_qty)::float AS open
         FROM sls_order_lines l WHERE l.order_id = $1 AND ${STOCK_LINE_SQL('l')} AND l.quantity > l.delivered_qty ORDER BY l.line_no`,
      [order.id],
    );
    const held = await this.stock.reserved(tx, lines.map((l) => l.id));
    const needs = lines.map((l) => ({ lineId: l.id, itemId: l.itemId, quantity: qty(l.open - (held.get(l.id) ?? 0)) })).filter((n) => n.quantity > 0);
    const got = await this.stock.reserve(tx, scope, order, needs);
    return qty([...got.values()].reduce((s, v) => s + v, 0));
  }

  async cancel(actor: Actor, workspaceId: string, id: string, body: { reason?: string | null; note?: string | null } = {}) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft', 'confirmed'], 'be cancelled');
      const [use] = await tx.query<{ shipped: number; invoiced: number }>(
        `SELECT (SELECT count(*)::int FROM sls_deliveries WHERE order_id = $1 AND status = 'shipped') AS shipped,
                (SELECT count(*)::int FROM crm_invoices WHERE sales_order_id = $1 AND status <> 'void' AND deleted_at IS NULL) AS invoiced`,
        [id],
      );
      if (use && (use.shipped > 0 || use.invoiced > 0)) {
        throw new ConflictError('SLS_ORDER_IN_USE', 'Goods were shipped or invoiced on this order; close it instead');
      }
      await this.guardDropShipPos(tx, id, 'cancelling the order');
      await tx.query(`UPDATE sls_deliveries SET status = 'cancelled', updated_at = now() WHERE order_id = $1 AND status = 'draft'`, [id]);
      const released = await this.stock.release(tx, scope, await this.lineIds(tx, id), `Sales order ${order.number} cancelled`);
      await tx.query(
        `UPDATE sls_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, cancel_note = $3, updated_at = now() WHERE id = $1`,
        [id, body.reason ?? 'customer_request', body.note ?? null],
      );
      await slsAudit(tx, scope, 'sls_order', id, 'cancelled', { released, reason: body.reason ?? 'customer_request' }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  /** Completes a confirmed order short: releases held stock; what was delivered can still be invoiced. */
  async close(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['confirmed'], 'be closed');
      const [draft] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM sls_deliveries WHERE order_id = $1 AND status = 'draft'`, [id]);
      if (draft?.n) throw new ConflictError('SLS_DELIVERY_OPEN', 'Ship or cancel the open delivery first');
      const [shipped] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM sls_deliveries WHERE order_id = $1 AND status = 'shipped'`, [id]);
      if (!shipped?.n) throw new ConflictError('SLS_NOTHING_SHIPPED', 'Nothing was shipped on this order; cancel it instead');
      await this.guardDropShipPos(tx, id, 'closing the order');
      const released = await this.stock.release(tx, scope, await this.lineIds(tx, id), `Sales order ${order.number} closed`);
      await tx.query(`UPDATE sls_orders SET closed_short = true, status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await refreshOrderStatus(tx, id);
      await slsAudit(tx, scope, 'sls_order', id, 'closed', { released }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  // ---- helpers

  private async resolveLines(tx: SqlExecutor, workspaceId: string, input: readonly LineInput[]) {
    const ids = [...new Set(input.map((l) => l.itemId).filter((x): x is string => !!x))];
    const items = ids.length
      ? await tx.query<{ id: string; name: string; sku: string; itemType: string; taxRate: number; isActive: boolean; preferredVendorId: string | null }>(
        `SELECT id, name, sku, item_type AS "itemType", tax_rate::float AS "taxRate", is_active AS "isActive", preferred_vendor_id AS "preferredVendorId"
           FROM scm_items WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, ids],
      )
      : [];
    const byId = new Map(items.map((i) => [i.id, i]));
    const vendorIds = [...new Set(input.map((l) => l.dropShipVendorId).filter((x): x is string => !!x))];
    const vendors = vendorIds.length
      ? await tx.query<{ id: string; name: string; status: string }>(
        `SELECT id, name, status FROM scm_vendors WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, vendorIds],
      )
      : [];
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    return input.map((l, i) => {
      const item = l.itemId ? byId.get(l.itemId) : undefined;
      if (l.itemId && !item) throw new ValidationError({ [`lines.${i}.itemId`]: 'Unknown item' });
      if (item && !item.isActive) throw new ValidationError({ [`lines.${i}.itemId`]: `${item.sku} is inactive` });
      if (item?.itemType === 'asset') throw new ValidationError({ [`lines.${i}.itemId`]: `${item.sku} is a fixed asset and cannot be sold here` });
      const description = l.description?.trim() || item?.name;
      if (!description) throw new ValidationError({ [`lines.${i}.description`]: 'Pick an item or describe the line' });
      const fulfillment = l.fulfillment ?? 'stock';
      let dropShipVendorId: string | null = null;
      if (fulfillment === 'drop_ship') {
        if (!item || item.itemType === 'service') throw new ValidationError({ [`lines.${i}.fulfillment`]: 'Only stocked items can be drop shipped' });
        dropShipVendorId = l.dropShipVendorId ?? item.preferredVendorId;
        if (!dropShipVendorId) throw new ValidationError({ [`lines.${i}.dropShipVendorId`]: `Choose the vendor who ships ${item.sku}` });
        if (l.dropShipVendorId) {
          const vendor = vendorById.get(l.dropShipVendorId);
          if (!vendor) throw new ValidationError({ [`lines.${i}.dropShipVendorId`]: 'Unknown vendor' });
          if (vendor.status !== 'active') throw new ValidationError({ [`lines.${i}.dropShipVendorId`]: `${vendor.name} is not an approved vendor` });
        }
      }
      return {
        fulfillment,
        dropShipVendorId,
        itemId: item?.id ?? null,
        description,
        quantity: qty(l.quantity),
        unitPrice: l.unitPrice,
        discountPct: l.discountPct ?? 0,
        taxRate: l.taxRate ?? item?.taxRate ?? 0,
      };
    });
  }

  private async writeLines(tx: SqlExecutor, workspaceId: string, orderId: string, companyId: string, lines: Awaited<ReturnType<OrdersService['resolveLines']>>) {
    const itemIds = [...new Set(lines.map((line) => line.itemId).filter((id): id is string => !!id))];
    const mapped = itemIds.length
      ? await tx.query<{ itemId: string; customerSku: string }>(
        `SELECT item_id AS "itemId", customer_sku AS "customerSku" FROM sls_customer_items WHERE company_id = $1 AND item_id = ANY($2::uuid[])`,
        [companyId, itemIds],
      )
      : [];
    const skuByItem = new Map(mapped.map((row) => [row.itemId, row.customerSku]));
    for (const [i, l] of lines.entries()) {
      const p = priceLine(l);
      await tx.query(
        `INSERT INTO sls_order_lines (id, order_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount,
                                      fulfillment, drop_ship_vendor_id, customer_sku)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [randomUUID(), orderId, workspaceId, i + 1, l.itemId, l.description, l.quantity, l.unitPrice, l.discountPct, l.taxRate, p.net, p.tax,
          l.fulfillment, l.dropShipVendorId, l.itemId ? skuByItem.get(l.itemId) ?? null : null],
      );
    }
  }

  /** Drop-ship purchase orders still open with the vendor would ship goods nobody is waiting for. */
  private async guardDropShipPos(tx: SqlExecutor, orderId: string, what: string) {
    const open = await tx.query<{ number: string }>(
      `SELECT p.number FROM scm_purchase_orders p
        WHERE p.drop_ship_order_id = $1 AND p.deleted_at IS NULL AND p.status IN ('draft','pending_approval','approved','sent','confirmed','partially_received')
          AND EXISTS (SELECT 1 FROM scm_po_lines pl WHERE pl.po_id = p.id AND pl.status <> 'cancelled' AND pl.received_qty < pl.quantity)
        ORDER BY p.created_at LIMIT 1`,
      [orderId],
    );
    if (open[0]) throw new ConflictError('SLS_DROP_SHIP_OPEN', `Cancel or close drop-ship purchase order ${open[0].number} before ${what}`);
  }

  private async lineIds(tx: SqlExecutor, orderId: string) {
    const rows = await tx.query<{ id: string }>(`SELECT id FROM sls_order_lines WHERE order_id = $1`, [orderId]);
    return rows.map((r) => r.id);
  }

  private async company(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; shipTo: string | null; billTo: string | null }>(
      `SELECT c.id, ${ADDRESS_SQL('c.shipping_address_id')} AS "shipTo", ${ADDRESS_SQL('c.billing_address_id')} AS "billTo"
         FROM crm_companies c WHERE c.id = $1 AND c.workspace_id = $2 AND c.deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new ValidationError({ companyId: 'Unknown customer' });
    return rows[0];
  }

  private async contact(tx: SqlExecutor, workspaceId: string, companyId: string, id: string) {
    const rows = await tx.query(`SELECT 1 FROM crm_contacts WHERE id = $1 AND workspace_id = $2 AND company_id = $3 AND deleted_at IS NULL`, [id, workspaceId, companyId]);
    if (!rows[0]) throw new ValidationError({ contactId: 'That contact does not belong to this customer' });
  }

  private async warehouse(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query(`SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!rows[0]) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<OrderRow> {
    const rows = await tx.query<OrderRow>(
      `SELECT id, number, status, warehouse_id AS "warehouseId", company_id AS "companyId"
         FROM sls_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Sales order', id);
    return rows[0];
  }

  private expect(order: OrderRow, allowed: Status[], what: string) {
    if (!allowed.includes(order.status)) throw new ConflictError('SLS_ORDER_STATE', `A ${order.status} order cannot ${what}`);
  }

}
