import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalOutcome, ApprovalRequestRow } from '../../approvals/engine.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import type { BudgetLedger } from '../budget.js';
import { APPROVAL_TYPES, audit, type AuditActor, contains, json, money, nextNumber, paged, pageFrom, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { fmtMoney, fmtQty, renderDocument } from '../documents.js';
import { refreshRequisitionStatus } from './stock.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

const poLine = z.object({
  id: uuid.optional(),
  requisitionLineId: optUuid,
  itemId: optUuid,
  description: z.string().trim().min(1).max(500).optional(),
  quantity: z.coerce.number().positive().max(1e9),
  uomId: optUuid,
  conversionFactor: z.coerce.number().positive().optional(),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  expectedDate: isoDate.nullable().optional(),
});

export const poBody = z.object({
  vendorId: uuid,
  requisitionId: optUuid,
  rfqId: optUuid,
  quotationId: optUuid,
  orderDate: isoDate.optional(),
  expectedDeliveryDate: isoDate.nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  exchangeRate: z.coerce.number().positive().default(1),
  shippingTotal: z.coerce.number().min(0).default(0),
  otherCharges: z.coerce.number().min(0).default(0),
  paymentTerms: optText(300),
  paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
  deliveryWarehouseId: optUuid,
  deliveryAddress: optText(1000),
  billingAddress: optText(1000),
  terms: optText(20000),
  notes: optText(5000),
  budgetId: optUuid,
  departmentId: optUuid,
  submit: z.boolean().default(false),
  lines: z.array(poLine).min(1).max(500),
});
export const poPatch = poBody.partial().extend({ changeSummary: z.string().trim().min(3).max(1000).optional() });

export const poListQuery = z.object({
  status: z.string().max(80).optional(),
  statuses: z.string().trim().max(200).optional(),
  vendorId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
  overdue: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const vendorPoActionBody = z.object({
  action: z.enum(['viewed', 'confirmed', 'declined', 'shipped', 'delivery_update', 'delayed']),
  note: optText(2000),
  eta: isoDate.nullable().optional(),
});

type PoRow = {
  id: string; number: string; revision: number; vendorId: string; requisitionId: string | null; status: string; currency: string;
  total: number; budgetId: string | null; departmentId: string | null; organizationId: string; workspaceId: string; createdBy: string;
  deliveryWarehouseId: string | null; expectedDeliveryDate: string | null;
};

const PO_ROW = `id, number, revision, vendor_id AS "vendorId", requisition_id AS "requisitionId", status, currency, total::float AS total,
  budget_id AS "budgetId", department_id AS "departmentId", organization_id AS "organizationId", workspace_id AS "workspaceId",
  created_by AS "createdBy", delivery_warehouse_id AS "deliveryWarehouseId", expected_delivery_date::text AS "expectedDeliveryDate"`;

type NormalLine = z.infer<typeof poLine> & {
  description: string; uomId: string | null; conversionFactor: number; taxRate: number; taxAmount: number; lineTotal: number; net: number;
};

const OPEN_STATUSES = ['approved', 'sent', 'confirmed', 'partially_received'];

export class PurchaseOrderService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly budgets: BudgetLedger,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, S.purchaseOrders);
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof poListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.purchaseOrders, S.receiving]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1', 'p.deleted_at IS NULL'];
      const statuses = (query.statuses ?? query.status ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) where.push(`p.status = ${p.add(statuses[0])}`);
      else if (statuses.length > 1) where.push(`p.status = ANY(${p.add(statuses)}::text[])`);
      if (query.vendorId) where.push(`p.vendor_id = ${p.add(query.vendorId)}`);
      if (query.q) where.push(`(p.number ILIKE ${p.add(contains(query.q))} OR v.name ILIKE $${p.values.length})`);
      if (query.overdue) where.push(`p.status IN ('sent','confirmed','partially_received') AND p.expected_delivery_date < CURRENT_DATE`);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT p.id, p.number, p.revision, p.status, p.order_date::text AS "orderDate", p.expected_delivery_date::text AS "expectedDeliveryDate",
                p.vendor_id AS "vendorId", v.name AS "vendorName", p.currency, ${cost ? 'p.total::float' : 'NULL::float'} AS total,
                p.requisition_id AS "requisitionId", r.number AS "requisitionNumber", p.sent_at AS "sentAt", p.confirmed_at AS "confirmedAt",
                (p.status IN ('sent','confirmed','partially_received') AND p.expected_delivery_date < CURRENT_DATE) AS overdue,
                (SELECT coalesce(sum(least(l.received_qty, l.quantity)) / nullif(sum(l.quantity), 0), 0)::float FROM scm_po_lines l WHERE l.po_id = p.id AND l.status <> 'cancelled') AS "receivedRatio",
                p.delivery_warehouse_id AS "deliveryWarehouseId", w.name AS "deliveryWarehouseName",
                p.drop_ship_order_id IS NOT NULL AS "dropShip",
                (SELECT count(*) FROM scm_po_lines l WHERE l.po_id = p.id AND l.status <> 'cancelled' AND l.received_qty < l.quantity)::int AS "openLines",
                (SELECT coalesce(sum(greatest(l.quantity - l.received_qty, 0)), 0) FROM scm_po_lines l WHERE l.po_id = p.id AND l.status <> 'cancelled')::float AS "outstandingQty",
                count(*) OVER()::int AS "totalCount"
           FROM scm_purchase_orders p JOIN scm_vendors v ON v.id = p.vendor_id LEFT JOIN scm_requisitions r ON r.id = p.requisition_id
           LEFT JOIN scm_warehouses w ON w.id = p.delivery_warehouse_id
          WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const detail = await this.detail(tx, workspaceId, id, null);
      if (!this.ctx.access.canSeeCost(scope)) {
        for (const k of ['subtotal', 'discountTotal', 'taxTotal', 'shippingTotal', 'otherCharges', 'total'] as const) (detail as Record<string, unknown>)[k] = null;
        for (const l of detail.lines as Record<string, unknown>[]) {
          l.unitPrice = null;
          l.lineTotal = null;
          l.taxAmount = null;
        }
      }
      return detail;
    });
  }

  /** Full PO with lines, receipts, revisions and the vendor-visible timeline. `vendorId` scopes it to the vendor portal. */
  async detail(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<Record<string, unknown> & { vendorId: string; status: string; number: string }>(
      `SELECT p.id, p.number, p.revision, p.status, p.order_date::text AS "orderDate", p.expected_delivery_date::text AS "expectedDeliveryDate",
              p.vendor_id AS "vendorId", v.name AS "vendorName", v.code AS "vendorCode", v.email AS "vendorEmail", p.currency,
              p.exchange_rate::float AS "exchangeRate", p.subtotal::float AS subtotal, p.discount_total::float AS "discountTotal",
              p.tax_total::float AS "taxTotal", p.shipping_total::float AS "shippingTotal", p.other_charges::float AS "otherCharges",
              p.total::float AS total, p.payment_terms AS "paymentTerms", p.payment_terms_days AS "paymentTermsDays",
              p.delivery_warehouse_id AS "deliveryWarehouseId", w.name AS "deliveryWarehouseName", p.delivery_address AS "deliveryAddress",
              p.billing_address AS "billingAddress", p.terms, p.notes, p.budget_id AS "budgetId", b.code AS "budgetCode",
              p.department_id AS "departmentId", p.requisition_id AS "requisitionId", r.number AS "requisitionNumber",
              p.rfq_id AS "rfqId", p.quotation_id AS "quotationId", p.approval_request_id AS "approvalRequestId", p.approved_at AS "approvedAt",
              p.sent_at AS "sentAt", p.confirmed_at AS "confirmedAt", p.vendor_note AS "vendorNote", p.closed_at AS "closedAt",
              p.cancelled_at AS "cancelledAt", p.cancel_reason AS "cancelReason", p.created_at AS "createdAt",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
              p.drop_ship_order_id AS "dropShipOrderId", (SELECT so.number FROM sls_orders so WHERE so.id = p.drop_ship_order_id) AS "dropShipOrderNumber"
         FROM scm_purchase_orders p JOIN scm_vendors v ON v.id = p.vendor_id
         LEFT JOIN scm_warehouses w ON w.id = p.delivery_warehouse_id LEFT JOIN scm_budgets b ON b.id = p.budget_id
         LEFT JOIN scm_requisitions r ON r.id = p.requisition_id LEFT JOIN core_users u ON u.id = p.created_by
        WHERE p.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL`,
      [id, workspaceId],
    );
    const po = rows[0];
    if (!po || (vendorId && po.vendorId !== vendorId)) throw new NotFoundError('Purchase order', id);
    if (vendorId && ['draft', 'pending_approval', 'approved', 'rejected'].includes(po.status)) throw new NotFoundError('Purchase order', id);
    const [lines, receipts, revisions, events, invoices] = await Promise.all([
      tx.query(
        `SELECT l.id, l.line_no AS "lineNo", l.requisition_line_id AS "requisitionLineId", l.item_id AS "itemId", i.sku, i.name AS "itemName",
                i.item_type AS "itemType", i.track_batch AS "trackBatch", i.track_serial AS "trackSerial", i.track_expiry AS "trackExpiry",
                l.description, l.quantity::float AS quantity, l.uom_id AS "uomId", u.code AS uom, l.conversion_factor::float AS "conversionFactor",
                l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", l.tax_rate::float AS "taxRate",
                l.tax_amount::float AS "taxAmount", l.line_total::float AS "lineTotal", l.received_qty::float AS "receivedQty",
                l.accepted_qty::float AS "acceptedQty", l.rejected_qty::float AS "rejectedQty", l.returned_qty::float AS "returnedQty",
                l.invoiced_qty::float AS "invoicedQty", greatest(l.quantity - l.received_qty, 0)::float AS "outstandingQty",
                l.expected_date::text AS "expectedDate", l.status
           FROM scm_po_lines l LEFT JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_uoms u ON u.id = l.uom_id
          WHERE l.po_id = $1 ORDER BY l.line_no`,
        [id],
      ),
      tx.query(`SELECT id, number, status, received_at AS "receivedAt", delivery_note_no AS "deliveryNoteNo" FROM scm_goods_receipts WHERE po_id = $1 ORDER BY created_at`, [id]),
      vendorId ? Promise.resolve([]) : tx.query(
        `SELECT r.revision, r.change_summary AS "changeSummary", r.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "changedByName"
           FROM scm_po_revisions r LEFT JOIN core_users u ON u.id = r.changed_by WHERE r.po_id = $1 ORDER BY r.revision DESC`,
        [id],
      ),
      tx.query(
        `SELECT e.id, e.event, e.note, e.eta::text AS eta, e.actor_type AS "actorType", e.created_at AS "createdAt",
                CASE WHEN e.actor_type = 'system' THEN 'System' ELSE trim(concat_ws(' ', u.first_name, u.last_name)) END AS "actorName"
           FROM scm_po_events e LEFT JOIN core_users u ON u.id = e.actor_id WHERE e.po_id = $1 ORDER BY e.created_at DESC`,
        [id],
      ),
      tx.query(`SELECT id, number, status, match_status AS "matchStatus", total::float AS total FROM scm_vendor_invoices WHERE po_id = $1 ORDER BY created_at`, [id]),
    ]);
    return { ...po, lines, receipts, revisions, events, invoices };
  }

  async revision(actor: Actor, workspaceId: string, id: string, revision: number) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.purchaseOrders]);
      const rows = await tx.query<{ snapshot: unknown; changeSummary: string | null; createdAt: Date }>(
        `SELECT r.snapshot, r.change_summary AS "changeSummary", r.created_at AS "createdAt" FROM scm_po_revisions r
           JOIN scm_purchase_orders p ON p.id = r.po_id WHERE r.po_id = $1 AND p.workspace_id = $2 AND r.revision = $3`,
        [id, workspaceId, revision],
      );
      if (!rows[0]) throw new NotFoundError('PO revision', String(revision));
      return rows[0];
    });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<PoRow> {
    const rows = await tx.query<PoRow>(`SELECT ${PO_ROW} FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Purchase order', id);
    return rows[0];
  }

  private async event(tx: SqlExecutor, poId: string, actor: AuditActor, event: string, note: string | null = null, eta: string | null = null) {
    await tx.query(`INSERT INTO scm_po_events (id, po_id, actor_type, actor_id, event, note, eta) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), poId, actor.type, actor.id, event, note, eta]);
  }

  private async normalise(tx: SqlExecutor, workspaceId: string, lines: z.infer<typeof poLine>[], requisitionId: string | null): Promise<NormalLine[]> {
    const out: NormalLine[] = [];
    for (const [index, line] of lines.entries()) {
      let description = line.description ?? '';
      let uomId = line.uomId ?? null;
      let taxRate = line.taxRate;
      let factor = line.conversionFactor ?? 1;
      if (line.itemId) {
        const items = await tx.query<{ sku: string; name: string; stockUomId: string; purchaseUomId: string | null; taxRate: number | null; isActive: boolean; itemType: string }>(
          `SELECT sku, name, stock_uom_id AS "stockUomId", purchase_uom_id AS "purchaseUomId", tax_rate::float AS "taxRate", is_active AS "isActive", item_type AS "itemType"
             FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [line.itemId, workspaceId],
        );
        const item = items[0];
        if (!item) throw new ValidationError({ [`lines.${index}.itemId`]: 'Unknown item' });
        if (!item.isActive) throw new ValidationError({ [`lines.${index}.itemId`]: `${item.sku} is inactive` });
        description ||= `${item.sku} · ${item.name}`;
        uomId ??= item.purchaseUomId ?? item.stockUomId;
        taxRate ??= item.taxRate ?? 0;
        if (line.conversionFactor === undefined && uomId !== item.stockUomId) {
          const conv = await tx.query<{ factor: number }>(
            `SELECT factor::float AS factor FROM scm_uom_conversions WHERE workspace_id = $1 AND from_uom_id = $2 AND to_uom_id = $3
              AND (item_id = $4 OR item_id IS NULL) ORDER BY (item_id IS NOT NULL) DESC LIMIT 1`,
            [workspaceId, uomId, item.stockUomId, line.itemId],
          );
          if (!conv[0]) throw new ValidationError({ [`lines.${index}.uomId`]: `No conversion from this unit to ${item.sku}'s stock unit` });
          factor = conv[0].factor;
        }
      } else if (!description) {
        throw new ValidationError({ [`lines.${index}.description`]: 'Describe the line or pick an item' });
      }
      if (line.requisitionLineId) {
        if (!requisitionId) throw new ValidationError({ [`lines.${index}.requisitionLineId`]: 'Link the PO to the requisition first' });
        const rl = await tx.query(`SELECT 1 AS x FROM scm_requisition_lines WHERE id = $1 AND requisition_id = $2`, [line.requisitionLineId, requisitionId]);
        if (rl.length === 0) throw new ValidationError({ [`lines.${index}.requisitionLineId`]: 'That line is not on the requisition' });
      }
      const gross = line.quantity * line.unitPrice;
      const net = money(gross - (gross * line.discountPct) / 100);
      const rate = taxRate ?? 0;
      const taxAmount = money((net * rate) / 100);
      out.push({ ...line, description, uomId, conversionFactor: factor, taxRate: rate, taxAmount, lineTotal: money(net + taxAmount), net });
    }
    return out;
  }

  private totals(lines: NormalLine[], shipping: number, other: number) {
    const subtotal = money(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const discount = money(lines.reduce((s, l) => s + l.quantity * l.unitPrice - l.net, 0));
    const tax = money(lines.reduce((s, l) => s + l.taxAmount, 0));
    return { subtotal, discount, tax, total: money(subtotal - discount + tax + shipping + other) };
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof poBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE);
      const result = await this.createTx(tx, scope, input);
      if (input.submit) await this.submitTx(tx, scope, result.id);
      return result;
    });
  }

  async createTx(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof poBody>) {
    const vendor = await tx.query<{ status: string; name: string; currency: string | null; paymentTerms: string | null; paymentTermsDays: number | null }>(
      `SELECT status, name, currency, payment_terms AS "paymentTerms", payment_terms_days AS "paymentTermsDays" FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [input.vendorId, scope.workspaceId],
    );
    const v = vendor[0];
    if (!v) throw new ValidationError({ vendorId: 'Unknown vendor' });
    if (v.status !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', `${v.name} is ${v.status.replace(/_/g, ' ')}; only approved vendors can receive orders`);
    let departmentId = input.departmentId ?? null;
    let budgetId = input.budgetId ?? null;
    let warehouseId = input.deliveryWarehouseId ?? null;
    if (input.requisitionId) {
      const req = await tx.query<{ status: string; departmentId: string | null; budgetId: string | null; warehouseId: string | null }>(
        `SELECT status, department_id AS "departmentId", budget_id AS "budgetId", delivery_warehouse_id AS "warehouseId" FROM scm_requisitions
          WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [input.requisitionId, scope.workspaceId],
      );
      const r = req[0];
      if (!r) throw new ValidationError({ requisitionId: 'Unknown requisition' });
      if (!['approved', 'sourcing', 'partially_ordered', 'partially_fulfilled'].includes(r.status)) {
        throw new ConflictError('REQUISITION_STATE', 'Purchase orders can only be raised from approved requisitions');
      }
      departmentId ??= r.departmentId;
      budgetId ??= r.budgetId;
      warehouseId ??= r.warehouseId;
    }
    const lines = await this.normalise(tx, scope.workspaceId, input.lines, input.requisitionId ?? null);
    if (!warehouseId && lines.some((l) => l.itemId)) {
      const wh = await tx.query<{ id: string }>(`SELECT id FROM scm_warehouses WHERE workspace_id = $1 AND is_default AND deleted_at IS NULL LIMIT 1`, [scope.workspaceId]);
      warehouseId = wh[0]?.id ?? null;
      if (!warehouseId) throw new ValidationError({ deliveryWarehouseId: 'Choose the warehouse that will receive these goods' });
    }
    await this.guardOverOrdering(tx, lines, null);
    const t = this.totals(lines, input.shippingTotal, input.otherCharges);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'purchase_order', scope.settings.prefixes);
    await tx.query(
      `INSERT INTO scm_purchase_orders (id, organization_id, workspace_id, number, revision, vendor_id, requisition_id, rfq_id, quotation_id, status,
                                        order_date, expected_delivery_date, currency, exchange_rate, subtotal, discount_total, tax_total, shipping_total,
                                        other_charges, total, payment_terms, payment_terms_days, delivery_warehouse_id, delivery_address, billing_address,
                                        terms, notes, budget_id, department_id, created_by)
       VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,'draft',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
      [
        id, scope.organizationId, scope.workspaceId, number, input.vendorId, input.requisitionId ?? null, input.rfqId ?? null, input.quotationId ?? null,
        input.orderDate ?? todayIso(), input.expectedDeliveryDate ?? null, input.currency ?? v.currency ?? scope.settings.baseCurrency, input.exchangeRate,
        t.subtotal, t.discount, t.tax, input.shippingTotal, input.otherCharges, t.total, input.paymentTerms ?? v.paymentTerms,
        input.paymentTermsDays ?? v.paymentTermsDays, warehouseId, input.deliveryAddress ?? null, input.billingAddress ?? null, input.terms ?? null,
        input.notes ?? null, budgetId, departmentId, scope.userId,
      ],
    );
    await this.insertLines(tx, scope.workspaceId, id, lines);
    await this.syncRequisitionOrdered(tx, id);
    await this.event(tx, id, scope.auditActor, 'created');
    await auditOf(tx, scope, 'purchase_order', id, 'created', { vendorId: input.vendorId, total: t.total, lines: lines.length }, number);
    return { id, number };
  }

  private async insertLines(tx: SqlExecutor, workspaceId: string, poId: string, lines: NormalLine[], startAt = 1) {
    await bulkInsert(
      tx,
      'scm_po_lines',
      ['id', 'po_id', 'workspace_id', 'line_no', 'requisition_line_id', 'item_id', 'description', 'quantity', 'uom_id', 'conversion_factor',
        'unit_price', 'discount_pct', 'tax_rate', 'tax_amount', 'line_total', 'expected_date', 'status'],
      lines.map((l, index) => [randomUUID(), poId, workspaceId, startAt + index, l.requisitionLineId ?? null, l.itemId ?? null, l.description, l.quantity, l.uomId,
        l.conversionFactor, l.unitPrice, l.discountPct, l.taxRate, l.taxAmount, l.lineTotal, l.expectedDate ?? null, 'open']),
    );
  }

  /** Prevents ordering more than a requisition line still needs across all live POs. */
  private async guardOverOrdering(tx: SqlExecutor, lines: NormalLine[], excludePoId: string | null) {
    const byLine = new Map<string, number>();
    for (const l of lines) if (l.requisitionLineId) byLine.set(l.requisitionLineId, (byLine.get(l.requisitionLineId) ?? 0) + l.quantity * l.conversionFactor);
    if (byLine.size === 0) return;
    const rows = await tx.query<{ id: string; quantity: number; covered: number; description: string }>(
      `SELECT rl.id, rl.quantity::float AS quantity, rl.description,
              (rl.issued_qty + rl.reserved_qty + coalesce((SELECT sum(pl.quantity * pl.conversion_factor) FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
                 WHERE pl.requisition_line_id = rl.id AND pl.status <> 'cancelled' AND p.status NOT IN ('cancelled','rejected') AND p.deleted_at IS NULL
                   AND ($2::uuid IS NULL OR p.id <> $2)), 0))::float AS covered
         FROM scm_requisition_lines rl WHERE rl.id = ANY($1::uuid[]) ORDER BY rl.id FOR UPDATE OF rl`,
      [[...byLine.keys()], excludePoId],
    );
    const found = new Map(rows.map((r) => [r.id, r]));
    for (const [lineId, wanted] of byLine) {
      const r = found.get(lineId);
      if (r && qty(r.covered + wanted) > qty(r.quantity) + 1e-6) {
        throw new ConflictError('REQUISITION_OVER_ORDERED', `"${r.description}" only needs ${qty(Math.max(r.quantity - r.covered, 0))} more`, { requisitionLineId: lineId });
      }
    }
  }

  /** Recomputes requisition line ordered quantities from live POs and refreshes the requisition status. */
  private async syncRequisitionOrdered(tx: SqlExecutor, poId: string) {
    const req = await tx.query<{ requisitionId: string | null }>(`SELECT requisition_id AS "requisitionId" FROM scm_purchase_orders WHERE id = $1`, [poId]);
    const requisitionId = req[0]?.requisitionId;
    if (!requisitionId) return;
    await tx.query(
      `UPDATE scm_requisition_lines rl SET
          ordered_qty = coalesce((SELECT sum(pl.quantity * pl.conversion_factor) FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
                                   WHERE pl.requisition_line_id = rl.id AND pl.status <> 'cancelled' AND p.status NOT IN ('cancelled','rejected') AND p.deleted_at IS NULL), 0),
          received_qty = coalesce((SELECT sum((pl.accepted_qty) * pl.conversion_factor) FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
                                   WHERE pl.requisition_line_id = rl.id AND p.status NOT IN ('cancelled','rejected')), 0)
        WHERE rl.requisition_id = $1`,
      [requisitionId],
    );
    await tx.query(
      `UPDATE scm_requisition_lines SET status = CASE
          WHEN status = 'cancelled' THEN status
          WHEN issued_qty + received_qty >= quantity THEN 'fulfilled'
          WHEN ordered_qty > 0 THEN 'ordered'
          WHEN reserved_qty > 0 THEN 'reserved'
          WHEN status = 'ordered' THEN 'sourcing'
          ELSE status END
        WHERE requisition_id = $1`,
      [requisitionId],
    );
    await refreshRequisitionStatus(tx, requisitionId);
  }

  /** Award flow: builds a draft PO from an accepted quotation. */
  readonly fromQuotation = async (tx: SqlExecutor, scope: SupplyScope, quotationId: string) => {
    const rows = await tx.query<{ vendorId: string; rfqId: string; requisitionId: string | null; currency: string | null; shippingTotal: number; paymentTerms: string | null; paymentTermsDays: number | null; deliveryDays: number | null; deliveryLocation: string | null }>(
      `SELECT q.vendor_id AS "vendorId", q.rfq_id AS "rfqId", r.requisition_id AS "requisitionId", q.currency, q.shipping_total::float AS "shippingTotal",
              q.payment_terms AS "paymentTerms", q.payment_terms_days AS "paymentTermsDays", q.delivery_days AS "deliveryDays", r.delivery_location AS "deliveryLocation"
         FROM scm_quotations q JOIN scm_rfqs r ON r.id = q.rfq_id WHERE q.id = $1 AND q.workspace_id = $2`,
      [quotationId, scope.workspaceId],
    );
    const q = rows[0];
    if (!q) throw new NotFoundError('Quotation', quotationId);
    const lines = await tx.query<{ requisitionLineId: string | null; itemId: string | null; description: string; quantity: number; uomId: string | null; unitPrice: number; discountPct: number; taxRate: number }>(
      `SELECT rl.requisition_line_id AS "requisitionLineId", rl.item_id AS "itemId", rl.description, ql.quantity::float AS quantity, rl.uom_id AS "uomId",
              ql.unit_price::float AS "unitPrice", ql.discount_pct::float AS "discountPct", ql.tax_rate::float AS "taxRate"
         FROM scm_quotation_lines ql JOIN scm_rfq_lines rl ON rl.id = ql.rfq_line_id WHERE ql.quotation_id = $1 ORDER BY rl.line_no`,
      [quotationId],
    );
    if (lines.length === 0) throw new ValidationError({ quotationId: 'The quotation has no lines' });
    return this.createTx(tx, scope, {
      vendorId: q.vendorId, requisitionId: q.requisitionId, rfqId: q.rfqId, quotationId, currency: q.currency ?? undefined, exchangeRate: 1,
      shippingTotal: q.shippingTotal, otherCharges: 0, paymentTerms: q.paymentTerms, paymentTermsDays: q.paymentTermsDays,
      expectedDeliveryDate: q.deliveryDays !== null ? new Date(Date.now() + q.deliveryDays * 86_400_000).toISOString().slice(0, 10) : null,
      deliveryAddress: q.deliveryLocation, submit: false,
      lines: lines.map((l) => ({ ...l, requisitionLineId: q.requisitionId ? l.requisitionLineId : null })),
    });
  };

  /**
   * Draft POs are edited in place. Approved/sent POs are revised: the current version is
   * snapshotted immutably, the revision number bumps, and the PO goes back through approval.
   */
  async update(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof poPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE);
      const po = await this.lock(tx, workspaceId, id);
      const revising = OPEN_STATUSES.includes(po.status);
      if (!revising && !['draft', 'rejected'].includes(po.status)) throw new ConflictError('PO_STATE', `A ${po.status.replace(/_/g, ' ')} purchase order cannot be changed`);
      if (revising) {
        if (!input.changeSummary) throw new ValidationError({ changeSummary: 'Explain what changed in this revision' });
        this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.UPDATE, 'Revising an issued PO needs update rights');
        if (input.vendorId && input.vendorId !== po.vendorId) throw new ConflictError('PO_VENDOR_LOCKED', 'The vendor cannot change after the order is issued; cancel and raise a new PO');
        const snapshot = await this.detail(tx, workspaceId, id, null);
        await tx.query(`INSERT INTO scm_po_revisions (id, po_id, revision, snapshot, change_summary, changed_by) VALUES ($1,$2,$3,$4,$5,$6)`, [
          randomUUID(), id, po.revision, json(snapshot), input.changeSummary, actor.userId,
        ]);
      }
      const map: Record<string, string> = {
        vendorId: 'vendor_id', orderDate: 'order_date', expectedDeliveryDate: 'expected_delivery_date', currency: 'currency', exchangeRate: 'exchange_rate',
        paymentTerms: 'payment_terms', paymentTermsDays: 'payment_terms_days', deliveryWarehouseId: 'delivery_warehouse_id', deliveryAddress: 'delivery_address',
        billingAddress: 'billing_address', terms: 'terms', notes: 'notes', budgetId: 'budget_id', departmentId: 'department_id',
        shippingTotal: 'shipping_total', otherCharges: 'other_charges',
      };
      const p = new Params([id]);
      const sets: string[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (input as Record<string, unknown>)[k];
        if (v !== undefined) sets.push(`${col} = ${p.add(v)}`);
      }
      if (input.vendorId) {
        const v = await tx.query<{ status: string }>(`SELECT status FROM scm_vendors WHERE id = $1 AND workspace_id = $2`, [input.vendorId, workspaceId]);
        if (v[0]?.status !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', 'Only approved vendors can receive orders');
      }
      if (input.lines) {
        const lines = await this.normalise(tx, workspaceId, input.lines, po.requisitionId);
        const existing = await tx.query<{ id: string; receivedQty: number; invoicedQty: number; lineNo: number }>(
          `SELECT id, received_qty::float AS "receivedQty", invoiced_qty::float AS "invoicedQty", line_no AS "lineNo" FROM scm_po_lines WHERE po_id = $1 FOR UPDATE`,
          [id],
        );
        const keep = new Set(lines.filter((l) => l.id).map((l) => l.id!));
        for (const e of existing) {
          if (!keep.has(e.id) && (e.receivedQty > 0 || e.invoicedQty > 0)) throw new ConflictError('PO_LINE_RECEIVED', `Line ${e.lineNo} has receipts or invoices and cannot be removed`);
        }
        await this.guardOverOrdering(tx, lines, id);
        const byId = new Map(existing.map((e) => [e.id, e]));
        const removed = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
        if (removed.length) await tx.query(`DELETE FROM scm_po_lines WHERE id = ANY($1::uuid[])`, [removed]);
        const updates: NormalLine[] = [];
        const added: NormalLine[] = [];
        const touched = new Set<string>();
        for (const l of lines) {
          if (!l.id) { added.push(l); continue; }
          const prior = byId.get(l.id);
          if (!prior) throw new ValidationError({ lines: 'A line does not belong to this purchase order' });
          if (touched.has(l.id)) throw new ValidationError({ lines: `Line ${prior.lineNo} appears more than once` });
          touched.add(l.id);
          if (l.quantity < prior.receivedQty - 1e-9) throw new ConflictError('PO_LINE_BELOW_RECEIVED', `Line ${prior.lineNo} cannot go below the ${prior.receivedQty} already received`);
          updates.push(l);
        }
        if (updates.length) {
          const col = <K extends keyof NormalLine>(k: K) => updates.map((l) => l[k] ?? null);
          await tx.query(
            `UPDATE scm_po_lines p SET item_id = u.item_id, description = u.description, quantity = u.quantity, uom_id = u.uom_id, conversion_factor = u.factor,
                    unit_price = u.unit_price, discount_pct = u.discount_pct, tax_rate = u.tax_rate, tax_amount = u.tax_amount, line_total = u.line_total,
                    expected_date = u.expected_date, requisition_line_id = u.req_line_id,
                    status = CASE WHEN p.received_qty >= u.quantity THEN 'received' WHEN p.received_qty > 0 THEN 'partially_received' ELSE 'open' END
               FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::numeric[], $5::uuid[], $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[], $10::numeric[],
                           $11::numeric[], $12::date[], $13::uuid[])
                 AS u(id, item_id, description, quantity, uom_id, factor, unit_price, discount_pct, tax_rate, tax_amount, line_total, expected_date, req_line_id)
              WHERE p.id = u.id`,
            [col('id'), col('itemId'), col('description'), col('quantity'), col('uomId'), col('conversionFactor'), col('unitPrice'), col('discountPct'),
              col('taxRate'), col('taxAmount'), col('lineTotal'), col('expectedDate'), col('requisitionLineId')],
          );
        }
        if (added.length) await this.insertLines(tx, workspaceId, id, added, Math.max(0, ...existing.map((e) => e.lineNo)) + 1);
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_purchase_orders SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await this.recalcTotals(tx, id);
      if (revising) {
        await tx.query(`UPDATE scm_purchase_orders SET revision = revision + 1, status = 'draft', approved_at = NULL, sent_at = NULL, confirmed_at = NULL WHERE id = $1`, [id]);
        if (po.budgetId) await this.budgets.releaseAll(tx, workspaceId, po.budgetId, 'committed', 'purchase_order', id, po.number, actor.userId, 'uncommit');
        await this.event(tx, id, scope.auditActor, 'revised', input.changeSummary ?? null);
      }
      await this.syncRequisitionOrdered(tx, id);
      await auditOf(tx, scope, 'purchase_order', id, revising ? 'revised' : 'updated', { fields: Object.keys(input), fromRevision: po.revision }, po.number);
      if (input.submit) await this.submitTx(tx, scope, id);
      return { id, revision: revising ? po.revision + 1 : po.revision };
    });
  }

  private async recalcTotals(tx: SqlExecutor, id: string) {
    await tx.query(
      `UPDATE scm_purchase_orders p SET
          subtotal = t.subtotal, discount_total = t.discount, tax_total = t.tax,
          total = t.subtotal - t.discount + t.tax + p.shipping_total + p.other_charges, updated_at = now()
         FROM (SELECT coalesce(sum(quantity * unit_price), 0) AS subtotal,
                      coalesce(sum(quantity * unit_price * discount_pct / 100), 0) AS discount,
                      coalesce(sum(tax_amount), 0) AS tax
                 FROM scm_po_lines WHERE po_id = $1 AND status <> 'cancelled') t
        WHERE p.id = $1`,
      [id],
    );
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE);
      return this.submitTx(tx, scope, id);
    });
  }

  async submitTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const po = await this.lock(tx, scope.workspaceId, id);
    if (!['draft', 'rejected'].includes(po.status)) throw new ConflictError('PO_STATE', `This purchase order is ${po.status.replace(/_/g, ' ')}`);
    const lines = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_po_lines WHERE po_id = $1 AND status <> 'cancelled'`, [id]);
    if ((lines[0]?.n ?? 0) === 0) throw new ValidationError({ lines: 'Add at least one line' });
    const vendor = await tx.query<{ status: string; name: string }>(`SELECT status, name FROM scm_vendors WHERE id = $1`, [po.vendorId]);
    if (vendor[0]?.status !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', `${vendor[0]?.name ?? 'The vendor'} is not an approved vendor`);
    let overBudget = false;
    if (po.budgetId && po.total > 0) {
      const releasing = po.requisitionId ? await this.budgets.heldBy(tx, po.budgetId, 'reserved', 'requisition', po.requisitionId) : 0;
      overBudget = (await this.budgets.check(tx, scope.workspaceId, po.budgetId, po.total, scope.settings.budgetControl, Math.min(releasing, po.total))).overBudget;
    }
    await tx.query(`UPDATE scm_purchase_orders SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    await this.event(tx, id, scope.auditActor, 'submitted');
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.purchaseOrder, entityId: id,
      entityRef: po.number, title: `${po.number}${po.revision > 0 ? ` rev ${po.revision}` : ''}: ${vendor[0]?.name ?? ''}`, amount: po.total, currency: po.currency,
      context: { departmentId: po.departmentId, vendorId: po.vendorId, overBudget, revision: po.revision, fromRequisition: Boolean(po.requisitionId) },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId,
      actionUrl: pageLink(scope.organizationId, scope.workspaceId, `purchase-orders/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_purchase_orders SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'purchase_order', id, 'submitted', { total: po.total, overBudget }, po.number);
    return { id, status: result.status === 'approved' ? 'approved' : 'pending_approval', overBudget };
  }

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const po = await this.lock(tx, request.workspaceId, request.entityId);
    const actor: AuditActor = { type: actorId ? 'user' : 'system', id: actorId };
    if (outcome !== 'approved') {
      const status = outcome === 'cancelled' ? 'draft' : outcome === 'returned' ? 'draft' : 'rejected';
      await tx.query(`UPDATE scm_purchase_orders SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1`, [po.id, status, request.id]);
      await this.event(tx, po.id, actor, 'rejected', comment);
      await audit(tx, { organizationId: po.organizationId, workspaceId: po.workspaceId, actor, entity: 'purchase_order', entityId: po.id, entityRef: po.number, action: outcome, data: { comment } });
      return;
    }
    await tx.query(`UPDATE scm_purchase_orders SET status = 'approved', approved_at = now(), approval_request_id = $2, updated_at = now() WHERE id = $1`, [po.id, request.id]);
    if (po.budgetId && po.total > 0) {
      if (po.requisitionId) {
        const held = await this.budgets.heldBy(tx, po.budgetId, 'reserved', 'requisition', po.requisitionId);
        const release = Math.min(held, po.total);
        if (release > 0) {
          await this.budgets.move(tx, { workspaceId: po.workspaceId, budgetId: po.budgetId, bucket: 'reserved', amount: -release, kind: 'release', sourceType: 'requisition', sourceId: po.requisitionId, sourceRef: po.number, actorId });
        }
      }
      const held = await this.budgets.heldBy(tx, po.budgetId, 'committed', 'purchase_order', po.id);
      const delta = money(po.total - held);
      if (delta !== 0) {
        await this.budgets.move(tx, { workspaceId: po.workspaceId, budgetId: po.budgetId, bucket: 'committed', amount: delta, kind: delta > 0 ? 'commit' : 'uncommit', sourceType: 'purchase_order', sourceId: po.id, sourceRef: po.number, actorId });
      }
    }
    await this.event(tx, po.id, actor, 'approved', comment);
    await audit(tx, { organizationId: po.organizationId, workspaceId: po.workspaceId, actor, entity: 'purchase_order', entityId: po.id, entityRef: po.number, action: 'approved', data: { comment } });
    await this.ctx.notifier.notify(tx, {
      userId: po.createdBy, workspaceId: po.workspaceId, kind: 'supply.po.approved', title: `${po.number} approved — ready to send`,
      actionUrl: pageLink(po.organizationId, po.workspaceId, `purchase-orders/${po.id}`), metadata: { poId: po.id },
    });
    this.ctx.emit(po.workspaceId, 'scm.po.approved', { poId: po.id, number: po.number, total: po.total, vendorId: po.vendorId });
  };

  async send(actor: Actor, workspaceId: string, id: string, input: { to?: string | null; message?: string | null }) {
    const { pdf, po, recipients } = await this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE);
      const po = await this.lock(tx, workspaceId, id);
      if (!['approved', 'sent', 'confirmed', 'partially_received'].includes(po.status)) throw new ConflictError('PO_NOT_APPROVED', 'Only approved purchase orders can be sent');
      if (po.status === 'approved') await tx.query(`UPDATE scm_purchase_orders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, id, scope.auditActor, 'sent', input.message ?? null);
      const contacts = await tx.query<{ email: string }>(
        `SELECT DISTINCT email FROM (
            SELECT c.email FROM scm_vendor_contacts c WHERE c.vendor_id = $1 AND c.is_primary AND c.email IS NOT NULL
            UNION SELECT v.email FROM scm_vendors v WHERE v.id = $1 AND v.email IS NOT NULL) x`,
        [po.vendorId],
      );
      const recipients = input.to ? [input.to] : contacts.map((c) => c.email);
      const portalUsers = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [po.vendorId]);
      await this.ctx.notifier.notifyMany(tx, portalUsers.map((u) => u.userId), {
        workspaceId, kind: 'vendor.po.received', title: `New purchase order ${po.number}`, body: input.message ?? '', actionUrl: `/vendor/orders/${id}`, metadata: { poId: id },
      });
      await auditOf(tx, scope, 'purchase_order', id, 'sent', { recipients }, po.number);
      const pdf = await this.pdfTx(tx, workspaceId, id);
      return { pdf, po, recipients };
    });
    for (const to of recipients) {
      void this.ctx.mailer
        .send({
          to, subject: `Purchase order ${po.number}`,
          text: `${input.message ? `${input.message}\n\n` : ''}Please find purchase order ${po.number} attached.\nConfirm or update delivery in the supplier portal: ${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/orders/${id}`,
          attachments: [{ filename: `${po.number}.pdf`, content: pdf, contentType: 'application/pdf' }],
        })
        .catch((error: unknown) => this.ctx.logger.warn({ err: error, poId: id }, 'po email failed'));
    }
    void this.ctx.integrations.safely('erp.pushPurchaseOrder', () => this.ctx.integrations.erp.pushPurchaseOrder({ workspaceId, poId: id, payload: { number: po.number, total: po.total } }));
    this.ctx.emit(workspaceId, 'scm.po.sent', { poId: id, number: po.number, vendorId: po.vendorId });
    return { id, sentTo: recipients };
  }

  async pdf(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.purchaseOrders, S.receiving]);
      const rows = await tx.query<{ number: string }>(`SELECT number FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Purchase order', id);
      return { fileName: `${rows[0].number}.pdf`, body: await this.pdfTx(tx, workspaceId, id) };
    });
  }

  async pdfTx(tx: SqlExecutor, workspaceId: string, id: string): Promise<Buffer> {
    const po = (await this.detail(tx, workspaceId, id, null)) as Record<string, unknown> & { lines: Record<string, unknown>[] };
    const org = await tx.query<{ name: string; workspace: string }>(
      `SELECT o.name, w.name AS workspace FROM core_workspaces w JOIN core_organizations o ON o.id = w.organization_id WHERE w.id = $1`,
      [workspaceId],
    );
    const vendor = await tx.query<Record<string, string | null>>(
      `SELECT name, legal_name AS "legalName", address_line1 AS a1, address_line2 AS a2, city, state, postal_code AS postal, country, email, phone, tax_id AS "taxId"
         FROM scm_vendors WHERE id = $1`,
      [po.vendorId],
    );
    const v = vendor[0] ?? {};
    const cur = String(po.currency ?? '');
    return renderDocument({
      title: 'Purchase Order', number: String(po.number), organizationName: org[0]?.name ?? 'Purchase Order',
      subtitle: Number(po.revision) > 0 ? `Revision ${String(po.revision)}` : null, status: String(po.status),
      parties: [
        { label: 'Vendor', lines: [v.legalName ?? v.name, v.a1, v.a2, [v.city, v.state, v.postal].filter(Boolean).join(', '), v.country, v.email, v.phone, v.taxId ? `Tax ID: ${v.taxId}` : null] },
        { label: 'Ship to', lines: [String(po.deliveryWarehouseName ?? ''), String(po.deliveryAddress ?? '')] },
        { label: 'Bill to', lines: [org[0]?.name, String(po.billingAddress ?? '')] },
      ],
      meta: [
        ['Order date', String(po.orderDate ?? '')], ['Expected delivery', po.expectedDeliveryDate as string | null], ['Currency', cur],
        ['Payment terms', (po.paymentTerms as string | null) ?? (po.paymentTermsDays != null ? `Net ${String(po.paymentTermsDays)}` : null)],
        ['Requisition', po.requisitionNumber as string | null], ['Buyer', po.createdByName as string | null],
      ],
      columns: [
        { key: 'no', label: '#', width: 4 }, { key: 'desc', label: 'Description', width: 36 }, { key: 'qty', label: 'Qty', width: 9, align: 'right' },
        { key: 'uom', label: 'Unit', width: 7 }, { key: 'price', label: 'Unit price', width: 13, align: 'right' }, { key: 'disc', label: 'Disc %', width: 8, align: 'right' },
        { key: 'tax', label: 'Tax %', width: 8, align: 'right' }, { key: 'total', label: 'Amount', width: 15, align: 'right' },
      ],
      rows: po.lines.map((l) => ({
        no: l.lineNo as number, desc: String(l.description), qty: fmtQty(l.quantity as number), uom: (l.uom as string | null) ?? '',
        price: fmtMoney(l.unitPrice as number, null), disc: fmtQty(l.discountPct as number), tax: fmtQty(l.taxRate as number), total: fmtMoney(l.lineTotal as number, null),
      })),
      totals: [
        ['Subtotal', fmtMoney(po.subtotal as number, cur)], ['Discount', fmtMoney(-Number(po.discountTotal ?? 0), cur)], ['Tax', fmtMoney(po.taxTotal as number, cur)],
        ['Shipping', fmtMoney(po.shippingTotal as number, cur)], ['Other charges', fmtMoney(po.otherCharges as number, cur)], ['Total', fmtMoney(po.total as number, cur)],
      ],
      sections: [{ heading: 'Notes', body: po.notes as string | null }, { heading: 'Terms & conditions', body: po.terms as string | null }],
      qrPayload: `zinx:po:${id}`,
      footer: `${org[0]?.name ?? ''} · PO ${String(po.number)}`,
    });
  }

  /** Vendor portal actions (view, confirm, decline, shipping and delivery updates). */
  async vendorActionTx(tx: SqlExecutor, workspaceId: string, vendorId: string, vendorUserId: string, poId: string, input: z.infer<typeof vendorPoActionBody>) {
    const po = await this.lock(tx, workspaceId, poId);
    if (po.vendorId !== vendorId) throw new NotFoundError('Purchase order', poId);
    if (!['sent', 'confirmed', 'partially_received'].includes(po.status)) throw new ConflictError('PO_STATE', 'This order is not open for updates');
    const actor: AuditActor = { type: 'vendor', id: vendorUserId };
    if (input.action === 'confirmed') {
      if (po.status !== 'sent') throw new ConflictError('PO_STATE', 'This order is already confirmed');
      await tx.query(`UPDATE scm_purchase_orders SET status = 'confirmed', confirmed_at = now(), vendor_note = $2, expected_delivery_date = coalesce($3::date, expected_delivery_date), updated_at = now() WHERE id = $1`, [poId, input.note ?? null, input.eta ?? null]);
    } else if (input.action === 'declined') {
      if (po.status !== 'sent') throw new ConflictError('PO_STATE', 'A confirmed order cannot be declined; contact the buyer');
      if (!input.note) throw new ValidationError({ note: 'Tell the buyer why you are declining' });
      await tx.query(`UPDATE scm_purchase_orders SET vendor_note = $2, updated_at = now() WHERE id = $1`, [poId, input.note]);
    } else if (input.action === 'viewed') {
      const seen = await tx.query(`SELECT 1 AS x FROM scm_po_events WHERE po_id = $1 AND event = 'viewed' LIMIT 1`, [poId]);
      if (seen.length > 0) return { id: poId };
    } else if (input.eta) {
      await tx.query(`UPDATE scm_purchase_orders SET expected_delivery_date = $2, vendor_note = coalesce($3, vendor_note), updated_at = now() WHERE id = $1`, [poId, input.eta, input.note ?? null]);
    }
    await this.event(tx, poId, actor, input.action, input.note ?? null, input.eta ?? null);
    await audit(tx, { organizationId: po.organizationId, workspaceId, actor, entity: 'purchase_order', entityId: poId, entityRef: po.number, action: `vendor_${input.action}`, data: input });
    if (input.action !== 'viewed') {
      const buyers = new Set([po.createdBy, ...(await holdersOf(tx, workspaceId, S.purchaseOrders, AccessLevel.UPDATE))]);
      await this.ctx.notifier.notifyMany(tx, [...buyers], {
        workspaceId, kind: `supply.po.vendor_${input.action}`, title: `${po.number}: vendor ${input.action.replace(/_/g, ' ')}`,
        body: [input.note, input.eta ? `ETA ${input.eta}` : null].filter(Boolean).join(' · '),
        actionUrl: pageLink(po.organizationId, workspaceId, `purchase-orders/${poId}`), metadata: { poId },
      });
    }
    return { id: poId };
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.UPDATE);
      const po = await this.lock(tx, workspaceId, id);
      if (['cancelled', 'closed', 'received'].includes(po.status)) throw new ConflictError('PO_STATE', `A ${po.status} purchase order cannot be cancelled`);
      const received = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_po_lines WHERE po_id = $1 AND (received_qty > 0 OR invoiced_qty > 0)`, [id]);
      if ((received[0]?.n ?? 0) > 0) throw new ConflictError('PO_HAS_RECEIPTS', 'Goods were already received or invoiced on this PO; short-close it instead');
      const grn = await tx.query(`SELECT 1 AS x FROM scm_goods_receipts WHERE po_id = $1 AND status IN ('draft','pending_inspection') LIMIT 1`, [id]);
      if (grn.length > 0) throw new ConflictError('PO_HAS_RECEIPTS', 'Cancel the draft goods receipt first');
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.purchaseOrder, id, actor.userId, reason);
      await tx.query(`UPDATE scm_purchase_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await tx.query(`UPDATE scm_po_lines SET status = 'cancelled' WHERE po_id = $1`, [id]);
      if (po.budgetId) await this.budgets.releaseAll(tx, workspaceId, po.budgetId, 'committed', 'purchase_order', id, po.number, actor.userId, 'uncommit');
      await this.syncRequisitionOrdered(tx, id);
      await this.event(tx, id, scope.auditActor, 'cancelled', reason);
      await auditOf(tx, scope, 'purchase_order', id, 'cancelled', { reason }, po.number);
      if (['sent', 'confirmed'].includes(po.status)) {
        const users = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [po.vendorId]);
        await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), { workspaceId, kind: 'vendor.po.cancelled', title: `Purchase order ${po.number} was cancelled`, body: reason, actionUrl: `/vendor/orders/${id}`, metadata: { poId: id } });
      }
    });
  }

  /** Short-close: stops further receipts and frees the commitment for the undelivered balance. */
  async close(actor: Actor, workspaceId: string, id: string, reason: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.UPDATE);
      const po = await this.lock(tx, workspaceId, id);
      if (!['sent', 'confirmed', 'partially_received', 'received', 'approved'].includes(po.status)) throw new ConflictError('PO_STATE', `A ${po.status} purchase order cannot be closed`);
      const pending = await tx.query(`SELECT 1 AS x FROM scm_goods_receipts WHERE po_id = $1 AND status IN ('draft','pending_inspection') LIMIT 1`, [id]);
      if (pending.length > 0) throw new ConflictError('PO_HAS_OPEN_RECEIPTS', 'Finish or cancel open goods receipts before closing');
      await this.closeTx(tx, po, scope.auditActor, actor.userId, reason);
      await auditOf(tx, scope, 'purchase_order', id, 'closed', { reason }, po.number);
    });
  }

  async closeTx(tx: SqlExecutor, po: PoRow, actor: AuditActor, actorId: string | null, reason: string | null) {
    await tx.query(`UPDATE scm_purchase_orders SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = $1`, [po.id]);
    await tx.query(`UPDATE scm_po_lines SET status = 'closed' WHERE po_id = $1 AND status IN ('open','partially_received','received')`, [po.id]);
    if (po.budgetId) {
      const owed = await tx.query<{ v: number }>(
        `SELECT coalesce(sum(greatest(accepted_qty - invoiced_qty, 0) * unit_price * (1 - discount_pct / 100) * (1 + tax_rate / 100)), 0)::float AS v
           FROM scm_po_lines WHERE po_id = $1`,
        [po.id],
      );
      const held = await this.budgets.heldBy(tx, po.budgetId, 'committed', 'purchase_order', po.id);
      const free = money(held - (owed[0]?.v ?? 0));
      if (free > 0) {
        await this.budgets.move(tx, { workspaceId: po.workspaceId, budgetId: po.budgetId, bucket: 'committed', amount: -free, kind: 'uncommit', sourceType: 'purchase_order', sourceId: po.id, sourceRef: po.number, note: 'PO closed', actorId });
      }
    }
    await this.event(tx, po.id, actor, 'closed', reason);
  }

  /** Called after every receipt / inspection to roll line + header status forward. */
  async refreshStatus(tx: SqlExecutor, poId: string) {
    await tx.query(
      `UPDATE scm_po_lines SET status = CASE
          WHEN status IN ('cancelled','closed') THEN status
          WHEN received_qty >= quantity THEN 'received'
          WHEN received_qty > 0 THEN 'partially_received'
          ELSE 'open' END
        WHERE po_id = $1`,
      [poId],
    );
    const rows = await tx.query<{ status: string; open: number; partial: number; lines: number }>(
      `SELECT p.status,
              count(l.id) FILTER (WHERE l.status = 'open')::int AS open,
              count(l.id) FILTER (WHERE l.status IN ('partially_received','received'))::int AS partial,
              count(l.id) FILTER (WHERE l.status <> 'cancelled')::int AS lines
         FROM scm_purchase_orders p LEFT JOIN scm_po_lines l ON l.po_id = p.id WHERE p.id = $1 GROUP BY p.id`,
      [poId],
    );
    const r = rows[0];
    if (!r || !['sent', 'confirmed', 'partially_received', 'received', 'approved'].includes(r.status)) return;
    const full = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_po_lines WHERE po_id = $1 AND status = 'received'`, [poId]);
    const next = r.lines > 0 && (full[0]?.n ?? 0) === r.lines ? 'received' : r.partial > 0 ? 'partially_received' : r.status;
    if (next !== r.status) await tx.query(`UPDATE scm_purchase_orders SET status = $2, updated_at = now() WHERE id = $1`, [poId, next]);
    await this.syncRequisitionOrdered(tx, poId);
  }

  /** Background: reminds buyers + vendors about overdue deliveries (once per PO per day). */
  async overdueReminders(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; number: string; vendorId: string; createdBy: string; organizationId: string; due: string }>(
        `SELECT p.id, p.number, p.vendor_id AS "vendorId", p.created_by AS "createdBy", p.organization_id AS "organizationId", p.expected_delivery_date::text AS due
           FROM scm_purchase_orders p
          WHERE p.workspace_id = $1 AND p.status IN ('sent','confirmed','partially_received') AND p.expected_delivery_date < CURRENT_DATE AND p.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM scm_po_events e WHERE e.po_id = p.id AND e.event = 'reminder' AND e.created_at > now() - interval '1 day')
          LIMIT 200`,
        [workspaceId],
      );
      for (const r of rows) {
        await this.event(tx, r.id, { type: 'system', id: null }, 'reminder', `Delivery overdue since ${r.due}`);
        await this.ctx.notifier.notify(tx, {
          userId: r.createdBy, workspaceId, kind: 'supply.po.overdue', title: `${r.number} delivery is overdue`, body: `Expected ${r.due}`,
          actionUrl: pageLink(r.organizationId, workspaceId, `purchase-orders/${r.id}`), metadata: { poId: r.id },
        });
        const users = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [r.vendorId]);
        await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), {
          workspaceId, kind: 'vendor.po.overdue', title: `Delivery for ${r.number} is overdue`, body: `Expected ${r.due}. Please post a delivery update.`, actionUrl: `/vendor/orders/${r.id}`, metadata: { poId: r.id },
        });
      }
      return rows.length;
    });
  }

  ownerUsers(tx: SqlExecutor, workspaceId: string) {
    return holdersOf(tx, workspaceId, S.purchaseOrders, AccessLevel.UPDATE);
  }
}
