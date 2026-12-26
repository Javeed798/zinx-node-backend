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
import { APPROVAL_TYPES, audit, type AuditActor, contains, json, money, nextNumber, paged, pageFrom, Params, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, employeeUserId, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { fmtMoney, fmtQty, renderDocument } from '../documents.js';
import { ensureBatch, type Movement, type PostContext, upsertSerials } from '../ledger.js';
import type { PurchaseOrderService } from './po.service.js';
import { itemTracking, scopePostContext, type StockService, systemPostContext } from './stock.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const serials = z.array(z.string().trim().min(1).max(120)).max(10_000).optional();

export const grnBody = z.object({
  poId: uuid,
  warehouseId: optUuid,
  receivingLocationId: optUuid,
  receivedAt: z.string().datetime().optional(),
  receiverEmployeeId: optUuid,
  deliveryNoteNo: optText(120),
  carrier: optText(120),
  vehicleNo: optText(60),
  vendorInvoiceRef: optText(120),
  requireInspection: z.boolean().optional(),
  notes: optText(5000),
  post: z.boolean().default(true),
  lines: z
    .array(
      z.object({
        poLineId: uuid,
        receivedQty: z.coerce.number().min(0),
        damagedQty: z.coerce.number().min(0).default(0),
        batchNo: optText(120),
        manufacturedOn: isoDate.nullable().optional(),
        expiryDate: isoDate.nullable().optional(),
        serialNos: serials,
        damagedSerialNos: serials,
        locationId: optUuid,
        notes: optText(1000),
      }),
    )
    .min(1)
    .max(500),
});

export const inspectionBody = z.object({
  checklist: z.array(z.object({ label: z.string().trim().min(1).max(200), passed: z.boolean(), note: optText(500) })).max(100).default([]),
  remarks: optText(5000),
  lines: z
    .array(
      z.object({
        grnLineId: uuid,
        acceptedQty: z.coerce.number().min(0),
        rejectedQty: z.coerce.number().min(0),
        acceptedSerialNos: serials,
        parameters: z.record(z.string(), z.unknown()).default({}),
        remarks: optText(1000),
      }),
    )
    .min(1),
});

export const RETURN_REASONS = ['damaged', 'incorrect_item', 'excess', 'quality', 'warranty', 'expired', 'other'] as const;

export const returnBody = z.object({
  vendorId: uuid,
  poId: optUuid,
  grnId: optUuid,
  warehouseId: uuid,
  reason: z.enum(RETURN_REASONS),
  resolution: z.enum(['credit_note', 'replacement', 'refund', 'none']).default('credit_note'),
  notes: optText(5000),
  submit: z.boolean().default(false),
  lines: z
    .array(
      z.object({
        grnLineId: optUuid,
        poLineId: optUuid,
        itemId: uuid,
        bucket: z.enum(['on_hand', 'quarantined', 'damaged']),
        locationId: optUuid,
        batchId: optUuid,
        serialNos: serials,
        quantity: z.coerce.number().positive(),
        note: optText(500),
      }),
    )
    .min(1)
    .max(200),
});

export const returnDispatchBody = z.object({ carrier: optText(120), trackingNo: optText(120), note: optText(1000) });
export const returnCloseBody = z.object({
  creditNoteNo: optText(120),
  creditAmount: z.coerce.number().min(0).nullable().optional(),
  refundAmount: z.coerce.number().min(0).nullable().optional(),
  refundStatus: z.enum(['pending', 'received', 'written_off']).nullable().optional(),
  replacementPoId: optUuid,
  note: optText(1000),
});

type PoLine = {
  id: string; itemId: string | null; description: string; quantity: number; receivedQty: number; conversionFactor: number;
  unitPrice: number; discountPct: number; requisitionLineId: string | null; status: string;
};

export class ReceivingService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly pos: PurchaseOrderService,
    private readonly stock: StockService,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.receiving) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  // --- Goods receipts --------------------------------------------------------------
  async list(actor: Actor, workspaceId: string, query: { status?: string; poId?: string; q?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.receiving]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['g.workspace_id = $1'];
      if (query.status) where.push(`g.status = ${p.add(query.status)}`);
      if (query.poId) where.push(`g.po_id = ${p.add(query.poId)}`);
      if (query.q) where.push(`(g.number ILIKE ${p.add(contains(query.q))} OR po.number ILIKE $${p.values.length} OR v.name ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT g.id, g.number, g.status, g.received_at AS "receivedAt", g.po_id AS "poId", po.number AS "poNumber", g.vendor_id AS "vendorId",
                v.name AS "vendorName", g.warehouse_id AS "warehouseId", w.name AS "warehouseName", g.delivery_note_no AS "deliveryNoteNo",
                g.requires_inspection AS "requiresInspection", g.posted_at AS "postedAt",
                (SELECT count(*)::int FROM scm_grn_lines l WHERE l.grn_id = g.id) AS "lineCount", count(*) OVER()::int AS "totalCount"
           FROM scm_goods_receipts g JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id
           JOIN scm_warehouses w ON w.id = g.warehouse_id
          WHERE ${where.join(' AND ')} ORDER BY g.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  /** What is still outstanding on a PO — the receiving screen starts here. */
  async receivable(actor: Actor, workspaceId: string, poId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.receiving]);
      const po = await this.pos.detail(tx, workspaceId, poId, null);
      if (!['approved', 'sent', 'confirmed', 'partially_received'].includes(String(po.status))) {
        throw new ConflictError('PO_NOT_RECEIVABLE', `PO ${String(po.number)} is ${String(po.status).replace(/_/g, ' ')} and cannot be received`);
      }
      return po;
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.receiving]);
      return this.detail(tx, workspaceId, id, this.ctx.access.canSeeCost(scope));
    });
  }

  private async detail(tx: SqlExecutor, workspaceId: string, id: string, cost: boolean) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT g.id, g.number, g.status, g.received_at AS "receivedAt", g.po_id AS "poId", po.number AS "poNumber", po.currency,
              g.vendor_id AS "vendorId", v.name AS "vendorName", g.warehouse_id AS "warehouseId", w.name AS "warehouseName",
              g.receiving_location_id AS "receivingLocationId", loc.full_code AS "receivingLocationCode", g.delivery_note_no AS "deliveryNoteNo",
              g.carrier, g.vehicle_no AS "vehicleNo", g.vendor_invoice_ref AS "vendorInvoiceRef", g.requires_inspection AS "requiresInspection",
              g.notes, g.posted_at AS "postedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "receivedByName"
         FROM scm_goods_receipts g JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id
         JOIN scm_warehouses w ON w.id = g.warehouse_id LEFT JOIN scm_locations loc ON loc.id = g.receiving_location_id
         LEFT JOIN core_users u ON u.id = g.received_by
        WHERE g.id = $1 AND g.workspace_id = $2`,
      [id, workspaceId],
    );
    const grn = rows[0];
    if (!grn) throw new NotFoundError('Goods receipt', id);
    const lines = await tx.query(
      `SELECT l.id, l.po_line_id AS "poLineId", pl.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.name AS "itemName", pl.description,
              i.track_serial AS "trackSerial", l.outstanding_qty::float AS "outstandingQty", l.received_qty::float AS "receivedQty",
              l.damaged_qty::float AS "damagedQty", l.missing_qty::float AS "missingQty", l.excess_qty::float AS "excessQty",
              l.accepted_qty::float AS "acceptedQty", l.rejected_qty::float AS "rejectedQty", l.returned_qty::float AS "returnedQty",
              l.batch_id AS "batchId", l.batch_no AS "batchNo", l.manufactured_on::text AS "manufacturedOn", l.expiry_date::text AS "expiryDate",
              l.serial_nos AS "serialNos", l.location_id AS "locationId", loc.full_code AS "locationCode",
              ${cost ? 'l.unit_cost::float' : 'NULL::float'} AS "unitCost", l.inspection_status AS "inspectionStatus", l.notes,
              u.code AS uom, pl.conversion_factor::float AS "conversionFactor"
         FROM scm_grn_lines l JOIN scm_po_lines pl ON pl.id = l.po_line_id LEFT JOIN scm_items i ON i.id = l.item_id
         LEFT JOIN scm_locations loc ON loc.id = l.location_id LEFT JOIN scm_uoms u ON u.id = pl.uom_id
        WHERE l.grn_id = $1 ORDER BY pl.line_no`,
      [id],
    );
    const inspections = await tx.query(
      `SELECT i.id, i.number, i.status, i.inspected_at AS "inspectedAt", i.remarks, i.checklist,
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "inspectorName"
         FROM scm_inspections i LEFT JOIN core_users u ON u.id = i.inspector_id WHERE i.grn_id = $1 ORDER BY i.created_at`,
      [id],
    );
    const attachments = await tx.query(
      `SELECT id, kind, file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", created_at AS "createdAt"
         FROM scm_attachments WHERE entity = 'grn' AND entity_id = $1 AND deleted_at IS NULL ORDER BY created_at`,
      [id],
    );
    return { ...grn, lines, inspections, attachments };
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof grnBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.receiving, AccessLevel.WRITE);
      return this.createTx(tx, scope, input);
    });
  }

  /** Creates (and by default posts) a goods receipt inside the caller's transaction. */
  async createTx(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof grnBody>) {
    const workspaceId = scope.workspaceId;
    const actor = { userId: scope.userId };
    const poRows = await tx.query<{ id: string; number: string; status: string; vendorId: string; warehouseId: string | null; exchangeRate: number; requisitionId: string | null; dropShip: boolean }>(
      `SELECT id, number, status, vendor_id AS "vendorId", delivery_warehouse_id AS "warehouseId", exchange_rate::float AS "exchangeRate", requisition_id AS "requisitionId",
              drop_ship_order_id IS NOT NULL AS "dropShip"
         FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [input.poId, workspaceId],
    );
    const po = poRows[0];
    if (!po) throw new NotFoundError('Purchase order', input.poId);
    if (po.dropShip) {
      throw new ConflictError('PO_DROP_SHIP', `PO ${po.number} is a drop shipment that goes straight to the customer; record the vendor's shipment on the sales order instead`);
    }
    if (!['approved', 'sent', 'confirmed', 'partially_received'].includes(po.status)) {
      throw new ConflictError('PO_NOT_RECEIVABLE', `PO ${po.number} is ${po.status.replace(/_/g, ' ')}; only approved, open orders can be received`);
    }
    const warehouseId = input.warehouseId ?? po.warehouseId;
    if (!warehouseId) throw new ValidationError({ warehouseId: 'Choose the receiving warehouse' });
    const wh = await tx.query<{ status: string }>(`SELECT status FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [warehouseId, workspaceId]);
    if (wh[0]?.status !== 'active') throw new ValidationError({ warehouseId: 'The receiving warehouse is not active' });
    let receivingLocationId = input.receivingLocationId ?? null;
    if (!receivingLocationId) {
      const loc = await tx.query<{ id: string }>(
        `SELECT id FROM scm_locations WHERE warehouse_id = $1 AND kind = 'receiving' AND is_active AND deleted_at IS NULL ORDER BY full_code LIMIT 1`,
        [warehouseId],
      );
      receivingLocationId = loc[0]?.id ?? null;
    }
    const requiresInspection = input.requireInspection ?? scope.settings.requireInspection;
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'goods_receipt', scope.settings.prefixes);
    await tx.query(
      `INSERT INTO scm_goods_receipts (id, organization_id, workspace_id, number, po_id, vendor_id, warehouse_id, receiving_location_id, status,
                                       received_at, received_by, receiver_employee_id, delivery_note_no, carrier, vehicle_no, vendor_invoice_ref,
                                       requires_inspection, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',coalesce($9::timestamptz, now()),$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, scope.organizationId, workspaceId, number, po.id, po.vendorId, warehouseId, receivingLocationId, input.receivedAt ?? null, actor.userId,
        input.receiverEmployeeId ?? scope.selfEmployeeId, input.deliveryNoteNo ?? null, input.carrier ?? null, input.vehicleNo ?? null,
        input.vendorInvoiceRef ?? null, requiresInspection, input.notes ?? null],
    );
    const seen = new Set<string>();
    for (const [index, line] of input.lines.entries()) {
      if (seen.has(line.poLineId)) throw new ValidationError({ [`lines.${index}.poLineId`]: 'Each PO line can appear once per receipt' });
      seen.add(line.poLineId);
      if (line.receivedQty === 0) continue;
      if (line.damagedQty > line.receivedQty) throw new ValidationError({ [`lines.${index}.damagedQty`]: 'Damaged cannot exceed received' });
      const pl = await this.lockPoLine(tx, po.id, line.poLineId, index);
      const outstanding = qty(Math.max(pl.quantity - pl.receivedQty, 0));
      const tolerance = qty((pl.quantity * scope.settings.qtyTolerancePct) / 100);
      const excess = qty(Math.max(line.receivedQty - outstanding, 0));
      if (excess > tolerance + 1e-9) {
        throw new ConflictError('OVER_RECEIPT', `Line ${index + 1}: only ${outstanding} outstanding (tolerance ${tolerance}); received ${line.receivedQty}`, { poLineId: pl.id, outstanding });
      }
      let batchId: string | null = null;
      let locationId = line.locationId ?? receivingLocationId;
      let unitCost: number | null = null;
      if (pl.itemId) {
        const item = await itemTracking(tx, workspaceId, pl.itemId);
        const extra = await tx.query<{ trackExpiry: boolean }>(`SELECT track_expiry AS "trackExpiry" FROM scm_items WHERE id = $1`, [pl.itemId]);
        const stockQty = qty(line.receivedQty * pl.conversionFactor);
        const damagedStock = qty(line.damagedQty * pl.conversionFactor);
        if (item.trackBatch && !line.batchNo) throw new ValidationError({ [`lines.${index}.batchNo`]: `${item.sku} is batch-tracked; enter the batch / lot number` });
        if (extra[0]?.trackExpiry && !line.expiryDate) throw new ValidationError({ [`lines.${index}.expiryDate`]: `${item.sku} tracks expiry; enter the expiry date` });
        if (item.trackSerial) {
          const good = line.serialNos?.length ?? 0;
          const bad = line.damagedSerialNos?.length ?? 0;
          if (!Number.isInteger(stockQty) || good !== stockQty - damagedStock || bad !== damagedStock) {
            throw new ValidationError({ [`lines.${index}.serialNos`]: `${item.sku} is serial-tracked; scan ${stockQty - damagedStock} good and ${damagedStock} damaged serial number(s)` });
          }
        }
        if (line.batchNo) batchId = await ensureBatch(tx, workspaceId, pl.itemId, line.batchNo, { manufacturedOn: line.manufacturedOn ?? null, expiryDate: line.expiryDate ?? null, sourceRef: number });
        if (locationId) {
          const loc = await tx.query(`SELECT 1 AS x FROM scm_locations WHERE id = $1 AND warehouse_id = $2 AND deleted_at IS NULL`, [locationId, warehouseId]);
          if (loc.length === 0) throw new ValidationError({ [`lines.${index}.locationId`]: 'That bin is not in the receiving warehouse' });
        } else {
          locationId = null;
        }
        unitCost = money(((pl.unitPrice * (1 - pl.discountPct / 100)) * po.exchangeRate) / pl.conversionFactor);
      }
      await tx.query(
        `INSERT INTO scm_grn_lines (id, grn_id, workspace_id, po_line_id, item_id, outstanding_qty, received_qty, damaged_qty, missing_qty, excess_qty,
                                    batch_id, batch_no, manufactured_on, expiry_date, serial_nos, location_id, unit_cost, inspection_status, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [randomUUID(), id, workspaceId, pl.id, pl.itemId, outstanding, line.receivedQty, line.damagedQty, qty(Math.max(outstanding - line.receivedQty, 0)), excess,
          batchId, line.batchNo ?? null, line.manufacturedOn ?? null, line.expiryDate ?? null,
          [...(line.serialNos ?? []), ...(line.damagedSerialNos ?? [])],
          locationId, unitCost, requiresInspection && pl.itemId ? 'pending' : 'not_required', line.notes ?? null],
      );
      if (line.damagedSerialNos?.length) {
        await tx.query(`UPDATE scm_grn_lines SET notes = concat_ws(E'\\n', notes, $2::text) WHERE grn_id = $1 AND po_line_id = $3`, [id, `Damaged serials: ${line.damagedSerialNos.join(', ')}`, pl.id]);
      }
    }
    const count = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_grn_lines WHERE grn_id = $1`, [id]);
    if ((count[0]?.n ?? 0) === 0) throw new ValidationError({ lines: 'Enter a received quantity on at least one line' });
    await auditOf(tx, scope, 'grn', id, 'created', { poId: po.id }, number);
    if (input.post) await this.postTx(tx, scope, id, Object.fromEntries(input.lines.map((l) => [l.poLineId, { good: l.serialNos ?? [], damaged: l.damagedSerialNos ?? [] }])));
    return { id, number };
  }

  private async lockPoLine(tx: SqlExecutor, poId: string, poLineId: string, index: number): Promise<PoLine> {
    const rows = await tx.query<PoLine>(
      `SELECT id, item_id AS "itemId", description, quantity::float AS quantity, received_qty::float AS "receivedQty", conversion_factor::float AS "conversionFactor",
              unit_price::float AS "unitPrice", discount_pct::float AS "discountPct", requisition_line_id AS "requisitionLineId", status
         FROM scm_po_lines WHERE id = $1 AND po_id = $2 FOR UPDATE`,
      [poLineId, poId],
    );
    const row = rows[0];
    if (!row) throw new ValidationError({ [`lines.${index}.poLineId`]: 'That line is not on this purchase order' });
    if (['cancelled', 'closed'].includes(row.status)) throw new ConflictError('PO_LINE_CLOSED', `Line "${row.description}" is ${row.status}`);
    return row;
  }

  async post(actor: Actor, workspaceId: string, id: string, serialsByLine: Record<string, { good: string[]; damaged: string[] }> = {}) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.receiving, AccessLevel.WRITE);
      return this.postTx(tx, scope, id, serialsByLine);
    });
  }

  /**
   * Posting moves goods into stock: inspected receipts land in quarantine (unvalued until accepted),
   * uninspected ones straight into on-hand at PO cost. Damaged units go to the damaged bucket.
   */
  private async postTx(tx: SqlExecutor, scope: SupplyScope, id: string, serialsByLine: Record<string, { good: string[]; damaged: string[] }>) {
    const rows = await tx.query<{ number: string; status: string; poId: string; warehouseId: string; requiresInspection: boolean; vendorId: string }>(
      `SELECT number, status, po_id AS "poId", warehouse_id AS "warehouseId", requires_inspection AS "requiresInspection", vendor_id AS "vendorId"
         FROM scm_goods_receipts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const grn = rows[0];
    if (!grn) throw new NotFoundError('Goods receipt', id);
    if (grn.status !== 'draft') throw new ConflictError('GRN_STATE', `Receipt ${grn.number} is already ${grn.status.replace(/_/g, ' ')}`);
    const po = await tx.query<{ status: string; number: string }>(`SELECT status, number FROM scm_purchase_orders WHERE id = $1 FOR UPDATE`, [grn.poId]);
    if (!['approved', 'sent', 'confirmed', 'partially_received'].includes(po[0]?.status ?? '')) throw new ConflictError('PO_NOT_RECEIVABLE', 'The purchase order is no longer open for receipt');
    const lines = await tx.query<{ id: string; poLineId: string; itemId: string | null; receivedQty: number; damagedQty: number; batchId: string | null; locationId: string | null; unitCost: number | null; serialNos: string[] | null; factor: number; outstanding: number; inspection: string; orderedQty: number }>(
      `SELECT l.id, l.po_line_id AS "poLineId", l.item_id AS "itemId", l.received_qty::float AS "receivedQty", l.damaged_qty::float AS "damagedQty",
              l.batch_id AS "batchId", l.location_id AS "locationId", l.unit_cost::float AS "unitCost", l.serial_nos AS "serialNos",
              pl.conversion_factor::float AS factor, greatest(pl.quantity - pl.received_qty, 0)::float AS outstanding, l.inspection_status AS inspection,
              pl.quantity::float AS "orderedQty"
         FROM scm_grn_lines l JOIN scm_po_lines pl ON pl.id = l.po_line_id WHERE l.grn_id = $1 ORDER BY pl.id FOR UPDATE OF pl`,
      [id],
    );
    const tolerancePct = scope.settings.qtyTolerancePct;
    const movements: Movement[] = [];
    const ctx = scopePostContext(scope, id);
    const tracking = new Map<string, Awaited<ReturnType<typeof itemTracking>>>();
    for (const l of lines) {
      if (l.receivedQty - l.outstanding > (l.orderedQty * tolerancePct) / 100 + 1e-9) {
        throw new ConflictError('OVER_RECEIPT', 'Another receipt was posted for this PO meanwhile; quantities now exceed the order. Re-open the receipt.');
      }
      const good = qty(l.receivedQty - l.damagedQty);
      const inspect = l.inspection === 'pending';
      if (l.itemId) {
        let item = tracking.get(l.itemId);
        if (!item) {
          item = await itemTracking(tx, scope.workspaceId, l.itemId);
          tracking.set(l.itemId, item);
        }
        const goodStock = qty(good * l.factor);
        const damagedStock = qty(l.damagedQty * l.factor);
        const fromBody = serialsByLine[l.poLineId];
        const goodSerials = item.trackSerial ? (fromBody?.good.length ? fromBody.good : (l.serialNos ?? []).slice(0, goodStock)) : null;
        const damagedSerials = item.trackSerial ? (fromBody?.damaged.length ? fromBody.damaged : (l.serialNos ?? []).slice(goodStock)) : null;
        if (item.itemType !== 'service') {
          const base = { itemId: l.itemId, warehouseId: grn.warehouseId, locationId: l.locationId, batchId: l.batchId, sourceType: 'grn', sourceId: id, sourceLineId: l.id, sourceRef: grn.number, enteredQty: l.receivedQty } as const;
          if (goodStock > 0) {
            movements.push({ ...base, bucket: inspect ? 'quarantined' : 'on_hand', quantity: goodStock, unitCost: inspect ? null : l.unitCost, movementType: 'receipt', reasonCode: 'receipt', reason: inspect ? `Received into quarantine for inspection (${po[0]!.number})` : `Received against ${po[0]!.number}`, serialNos: goodSerials });
            if (goodSerials?.length) await upsertSerials(tx, scope.workspaceId, l.itemId, goodSerials, { status: inspect ? 'quarantined' : 'in_stock', warehouseId: grn.warehouseId, locationId: l.locationId, batchId: l.batchId, sourceRef: grn.number, expect: ['new', 'returned_to_vendor'] });
          }
          if (damagedStock > 0) {
            movements.push({ ...base, bucket: 'damaged', quantity: damagedStock, unitCost: null, movementType: 'receipt', reasonCode: 'damage', reason: `Arrived damaged (${po[0]!.number})`, serialNos: damagedSerials });
            if (damagedSerials?.length) await upsertSerials(tx, scope.workspaceId, l.itemId, damagedSerials, { status: 'damaged', warehouseId: grn.warehouseId, locationId: l.locationId, batchId: l.batchId, sourceRef: grn.number, expect: ['new', 'returned_to_vendor'] });
          }
        }
        if (!inspect) {
          await tx.query(`UPDATE scm_grn_lines SET accepted_qty = $2 WHERE id = $1`, [l.id, good]);
          if (l.unitCost !== null) await tx.query(`UPDATE scm_items SET last_purchase_price = $2, updated_at = now() WHERE id = $1`, [l.itemId, l.unitCost]);
        }
      } else if (!inspect) {
        await tx.query(`UPDATE scm_grn_lines SET accepted_qty = $2 WHERE id = $1`, [l.id, good]);
      }
      await tx.query(
        `UPDATE scm_po_lines SET received_qty = received_qty + $2, accepted_qty = accepted_qty + $3, rejected_qty = rejected_qty + $4 WHERE id = $1`,
        [l.poLineId, l.receivedQty, inspect ? 0 : good, l.damagedQty],
      );
    }
    await this.ctx.ledger.post(tx, ctx, movements);
    const pendingInspection = lines.some((l) => l.inspection === 'pending');
    await tx.query(`UPDATE scm_goods_receipts SET status = $2, posted_at = now(), updated_at = now() WHERE id = $1`, [id, pendingInspection ? 'pending_inspection' : 'completed']);
    let inspectionId: string | null = null;
    if (pendingInspection) {
      inspectionId = randomUUID();
      const qc = await nextNumber(tx, scope.organizationId, 'inspection', scope.settings.prefixes);
      const template = await tx.query<{ id: string; checklist: unknown }>(
        `SELECT t.id, t.checklist FROM scm_inspection_templates t
          WHERE t.workspace_id = $1 AND t.is_active AND (t.category_id IS NULL OR t.category_id IN (
            SELECT i.category_id FROM scm_grn_lines l JOIN scm_items i ON i.id = l.item_id WHERE l.grn_id = $2))
          ORDER BY (t.category_id IS NOT NULL) DESC, t.created_at LIMIT 1`,
        [scope.workspaceId, id],
      );
      await tx.query(
        `INSERT INTO scm_inspections (id, organization_id, workspace_id, number, grn_id, template_id, status, checklist) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`,
        [inspectionId, scope.organizationId, scope.workspaceId, qc, id, template[0]?.id ?? null, json(template[0]?.checklist ?? [])],
      );
      const inspectors = await holdersOf(tx, scope.workspaceId, S.receiving, AccessLevel.UPDATE);
      await this.ctx.notifier.notifyMany(tx, inspectors, {
        workspaceId: scope.workspaceId, kind: 'supply.inspection.pending', title: `Inspection ${qc} waiting for ${grn.number}`, body: `PO ${po[0]!.number}`,
        actionUrl: pageLink(scope.organizationId, scope.workspaceId, `receiving/${id}`), metadata: { grnId: id, inspectionId },
      });
    }
    await tx.query(`INSERT INTO scm_po_events (id, po_id, actor_type, actor_id, event, note) VALUES ($1,$2,$3,$4,'received',$5)`, [randomUUID(), grn.poId, scope.auditActor.type, scope.auditActor.id, `Goods receipt ${grn.number}`]);
    await this.pos.refreshStatus(tx, grn.poId);
    if (!pendingInspection) await this.afterAccepted(tx, ctx, id);
    await auditOf(tx, scope, 'grn', id, 'posted', { lines: lines.length, pendingInspection }, grn.number);
    this.ctx.emit(scope.workspaceId, 'scm.grn.posted', { grnId: id, number: grn.number, poId: grn.poId, vendorId: grn.vendorId, pendingInspection });
    return { id, status: pendingInspection ? 'pending_inspection' : 'completed', inspectionId };
  }

  /**
   * Once goods are accepted into on-hand: reserve them for the originating requisition (and queue a
   * pick list for the requester), and tell asset managers about asset-type items to capitalise.
   */
  private async afterAccepted(tx: SqlExecutor, ctx: PostContext, grnId: string) {
    const rows = await tx.query<{ itemId: string; acceptedStock: number; requisitionId: string | null; requisitionLineId: string | null; itemType: string; warehouseId: string; reqNumber: string | null; requesterEmployeeId: string | null; requesterUserId: string | null; departmentId: string | null; grnNumber: string; lineOpen: number; organizationId: string }>(
      `SELECT l.item_id AS "itemId", (l.accepted_qty * pl.conversion_factor)::float AS "acceptedStock", r.id AS "requisitionId",
              pl.requisition_line_id AS "requisitionLineId", i.item_type AS "itemType", g.warehouse_id AS "warehouseId", r.number AS "reqNumber",
              r.requester_employee_id AS "requesterEmployeeId", r.requester_user_id AS "requesterUserId", r.department_id AS "departmentId",
              g.number AS "grnNumber", g.organization_id AS "organizationId",
              coalesce((SELECT rl.quantity - rl.reserved_qty - rl.issued_qty FROM scm_requisition_lines rl WHERE rl.id = pl.requisition_line_id), 0)::float AS "lineOpen"
         FROM scm_grn_lines l JOIN scm_goods_receipts g ON g.id = l.grn_id JOIN scm_po_lines pl ON pl.id = l.po_line_id
         JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_requisition_lines rl0 ON rl0.id = pl.requisition_line_id
         LEFT JOIN scm_requisitions r ON r.id = rl0.requisition_id
        WHERE l.grn_id = $1 AND l.accepted_qty > 0`,
      [grnId],
    );
    const issueLines: { itemId: string; requestedQty: number; locationId: string | null; batchId: string | null; reservationId: string }[] = [];
    const sourceLines: string[] = [];
    let target: (typeof rows)[number] | null = null;
    for (const r of rows) {
      if (r.requisitionLineId && r.requisitionId && ['stock', 'consumable', 'asset'].includes(r.itemType) && r.lineOpen > 0) {
        const want = qty(Math.min(r.lineOpen, r.acceptedStock));
        const result = await this.stock.allocate(tx, ctx, {
          itemId: r.itemId, warehouseId: r.warehouseId, quantity: want, sourceType: 'requisition', sourceId: r.requisitionId, sourceRef: r.reqNumber,
          departmentId: r.departmentId, employeeId: r.requesterEmployeeId, createdBy: ctx.actor.id, partial: true,
        });
        if (result.reserved > 0) {
          await tx.query(`UPDATE scm_requisition_lines SET reserved_qty = reserved_qty + $2, status = 'reserved' WHERE id = $1`, [r.requisitionLineId, result.reserved]);
          for (const res of result.reservations) {
            issueLines.push({ itemId: r.itemId, requestedQty: res.quantity, locationId: res.locationId, batchId: res.batchId, reservationId: res.id });
            sourceLines.push(r.requisitionLineId);
          }
          target = r;
        }
      }
    }
    if (target && issueLines.length > 0 && target.requisitionId) {
      const settings = await tx.query<{ prefixes: Record<string, string> }>(`SELECT prefixes FROM scm_settings WHERE workspace_id = $1`, [ctx.workspaceId]);
      const issue = await this.stock.createIssueTx(
        tx,
        { organizationId: ctx.organizationId, workspaceId: ctx.workspaceId, userId: ctx.actor.id ?? target.requesterUserId ?? '', prefixes: settings[0]?.prefixes ?? {} },
        { warehouseId: target.warehouseId, issueType: 'requisition', sourceType: 'requisition', sourceId: target.requisitionId, sourceRef: target.reqNumber,
          recipientEmployeeId: target.requesterEmployeeId, departmentId: target.departmentId, notes: `Received on ${target.grnNumber}`, lines: issueLines },
        sourceLines,
      );
      const pickers = await holdersOf(tx, ctx.workspaceId, S.fulfillment, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, pickers, {
        workspaceId: ctx.workspaceId, kind: 'supply.issue.ready', title: `Pick list ${issue.number} for ${target.reqNumber ?? ''}`, body: `Goods arrived on ${target.grnNumber}`,
        actionUrl: pageLink(ctx.organizationId, ctx.workspaceId, `fulfillment/${issue.id}`), metadata: { issueId: issue.id },
      });
      if (target.requesterUserId) {
        await this.ctx.notifier.notify(tx, {
          userId: target.requesterUserId, workspaceId: ctx.workspaceId, kind: 'supply.requisition.arrived', title: `Items for ${target.reqNumber ?? 'your request'} have arrived`,
          body: 'They are being prepared for handover.', actionUrl: '/people/resources', metadata: { requisitionId: target.requisitionId },
        });
      }
    }
    const assets = rows.filter((r) => r.itemType === 'asset');
    if (assets.length > 0) {
      const managers = await holdersOf(tx, ctx.workspaceId, S.assets, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, managers, {
        workspaceId: ctx.workspaceId, kind: 'supply.assets.to_register', title: `${assets.length} asset line(s) received on ${assets[0]!.grnNumber}`,
        body: 'Register / capitalise them in Asset Management.', actionUrl: pageLink(assets[0]!.organizationId, ctx.workspaceId, `assets?fromGrn=${grnId}`), metadata: { grnId },
      });
    }
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.receiving, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string }>(`UPDATE scm_goods_receipts SET status = 'cancelled', notes = concat_ws(E'\\n', notes, $3::text), updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'draft' RETURNING number`, [id, workspaceId, `Cancelled: ${reason}`]);
      if (!rows[0]) throw new ConflictError('GRN_STATE', 'Only draft receipts can be cancelled; posted stock is corrected through a purchase return or adjustment');
      await auditOf(tx, scope, 'grn', id, 'cancelled', { reason }, rows[0].number);
    });
  }

  // --- Inspection ---------------------------------------------------------------------
  async listInspections(actor: Actor, workspaceId: string, status: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.receiving]);
      return tx.query(
        `SELECT i.id, i.number, i.status, i.grn_id AS "grnId", g.number AS "grnNumber", po.number AS "poNumber", v.name AS "vendorName",
                i.inspected_at AS "inspectedAt", i.created_at AS "createdAt"
           FROM scm_inspections i JOIN scm_goods_receipts g ON g.id = i.grn_id JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id
          WHERE i.workspace_id = $1 AND ($2::text IS NULL OR i.status = $2) ORDER BY i.created_at DESC LIMIT 200`,
        [workspaceId, status ?? null],
      );
    });
  }

  async inspect(actor: Actor, workspaceId: string, inspectionId: string, input: z.infer<typeof inspectionBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.receiving, AccessLevel.UPDATE, 'Quality inspection needs receiving update rights');
      const rows = await tx.query<{ grnId: string; status: string; number: string; grnNumber: string; warehouseId: string; poId: string; vendorId: string }>(
        `SELECT i.grn_id AS "grnId", i.status, i.number, g.number AS "grnNumber", g.warehouse_id AS "warehouseId", g.po_id AS "poId", g.vendor_id AS "vendorId"
           FROM scm_inspections i JOIN scm_goods_receipts g ON g.id = i.grn_id WHERE i.id = $1 AND i.workspace_id = $2 FOR UPDATE OF i, g`,
        [inspectionId, workspaceId],
      );
      const insp = rows[0];
      if (!insp) throw new NotFoundError('Inspection', inspectionId);
      if (insp.status !== 'pending') throw new ConflictError('INSPECTION_STATE', `Inspection ${insp.number} is ${insp.status}`);
      const ctx = scopePostContext(scope, inspectionId);
      const movements: Movement[] = [];
      let rejectedAny = false;
      const grnLines = new Map(
        (await tx.query<{ id: string; poLineId: string; itemId: string | null; good: number; inspection: string; batchId: string | null; locationId: string | null; unitCost: number | null; factor: number; serialNos: string[] | null }>(
          `SELECT l.id, l.po_line_id AS "poLineId", l.item_id AS "itemId", (l.received_qty - l.damaged_qty)::float AS good, l.inspection_status AS inspection,
                  l.batch_id AS "batchId", l.location_id AS "locationId", l.unit_cost::float AS "unitCost", pl.conversion_factor::float AS factor, l.serial_nos AS "serialNos"
             FROM scm_grn_lines l JOIN scm_po_lines pl ON pl.id = l.po_line_id WHERE l.id = ANY($1::uuid[]) AND l.grn_id = $2 ORDER BY l.id FOR UPDATE OF l`,
          [input.lines.map((l) => l.grnLineId), insp.grnId],
        )).map((r) => [r.id, r]),
      );
      const tracking = new Map<string, Awaited<ReturnType<typeof itemTracking>>>();
      const seen = new Set<string>();
      for (const [index, line] of input.lines.entries()) {
        const g = grnLines.get(line.grnLineId);
        if (g && seen.has(g.id)) throw new ValidationError({ [`lines.${index}.grnLineId`]: 'Each receipt line can be inspected once' });
        if (g) seen.add(g.id);
        if (!g) throw new ValidationError({ [`lines.${index}.grnLineId`]: 'That line is not on this receipt' });
        if (g.inspection !== 'pending') throw new ConflictError('INSPECTION_STATE', `Line ${index + 1} was already inspected`);
        if (Math.abs(line.acceptedQty + line.rejectedQty - g.good) > 1e-9) {
          throw new ValidationError({ [`lines.${index}.acceptedQty`]: `Accepted + rejected must equal the ${g.good} received in good condition` });
        }
        const status = line.rejectedQty === 0 ? 'passed' : line.acceptedQty === 0 ? 'failed' : 'partial';
        if (line.rejectedQty > 0) rejectedAny = true;
        await tx.query(
          `INSERT INTO scm_inspection_lines (id, inspection_id, grn_line_id, inspected_qty, accepted_qty, rejected_qty, parameters, remarks) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), inspectionId, g.id, g.good, line.acceptedQty, line.rejectedQty, json(line.parameters), line.remarks ?? null],
        );
        await tx.query(`UPDATE scm_grn_lines SET accepted_qty = $2, rejected_qty = $3, inspection_status = $4 WHERE id = $1`, [g.id, line.acceptedQty, line.rejectedQty, status]);
        await tx.query(`UPDATE scm_po_lines SET accepted_qty = accepted_qty + $2, rejected_qty = rejected_qty + $3 WHERE id = $1`, [g.poLineId, line.acceptedQty, line.rejectedQty]);
        if (!g.itemId || line.acceptedQty === 0) continue;
        let item = tracking.get(g.itemId);
        if (!item) {
          item = await itemTracking(tx, workspaceId, g.itemId);
          tracking.set(g.itemId, item);
        }
        if (item.itemType === 'service') continue;
        const stockQty = qty(line.acceptedQty * g.factor);
        let accepted: string[] | null = null;
        if (item.trackSerial) {
          const pool = new Set((g.serialNos ?? []).map((s) => s.toLowerCase()));
          accepted = line.acceptedSerialNos ?? [];
          if (accepted.length !== stockQty || accepted.some((s) => !pool.has(s.toLowerCase()))) {
            throw new ValidationError({ [`lines.${index}.acceptedSerialNos`]: `Pick the ${stockQty} accepted serial number(s) from this receipt` });
          }
          await upsertSerials(tx, workspaceId, g.itemId, accepted, { status: 'in_stock', warehouseId: insp.warehouseId, locationId: g.locationId, batchId: g.batchId, sourceRef: insp.number, expect: ['quarantined'] });
        }
        const base = { itemId: g.itemId, warehouseId: insp.warehouseId, locationId: g.locationId, batchId: g.batchId, sourceType: 'inspection', sourceId: inspectionId, sourceLineId: g.id, sourceRef: insp.number, serialNos: accepted } as const;
        movements.push({ ...base, bucket: 'quarantined', quantity: -stockQty, movementType: 'inspection_accept', reasonCode: 'inspection', reason: `Passed inspection ${insp.number}` });
        movements.push({ ...base, bucket: 'on_hand', quantity: stockQty, unitCost: g.unitCost, movementType: 'inspection_accept', reasonCode: 'inspection', reason: `Passed inspection ${insp.number}` });
        if (g.unitCost !== null) await tx.query(`UPDATE scm_items SET last_purchase_price = $2, updated_at = now() WHERE id = $1`, [g.itemId, g.unitCost]);
      }
      await this.ctx.ledger.post(tx, ctx, movements);
      const remaining = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_grn_lines WHERE grn_id = $1 AND inspection_status = 'pending'`, [insp.grnId]);
      const done = (remaining[0]?.n ?? 0) === 0;
      if (done) {
        await tx.query(`UPDATE scm_inspections SET status = 'completed', checklist = $2, remarks = $3, inspector_id = $4, inspected_at = now(), updated_at = now() WHERE id = $1`, [inspectionId, json(input.checklist), input.remarks ?? null, actor.userId]);
        await tx.query(`UPDATE scm_goods_receipts SET status = 'completed', updated_at = now() WHERE id = $1`, [insp.grnId]);
      } else {
        await tx.query(`UPDATE scm_inspections SET checklist = $2, remarks = $3, inspector_id = $4, updated_at = now() WHERE id = $1`, [inspectionId, json(input.checklist), input.remarks ?? null, actor.userId]);
      }
      await this.pos.refreshStatus(tx, insp.poId);
      await this.afterAccepted(tx, ctx, insp.grnId);
      await auditOf(tx, scope, 'inspection', inspectionId, 'recorded', { lines: input.lines.length, rejected: rejectedAny, completed: done }, insp.number);
      if (rejectedAny) {
        const buyers = await holdersOf(tx, workspaceId, S.returns, AccessLevel.WRITE);
        await this.ctx.notifier.notifyMany(tx, buyers, {
          workspaceId, kind: 'supply.inspection.failed', title: `Inspection ${insp.number} rejected goods`, body: `Receipt ${insp.grnNumber} — raise a purchase return`,
          actionUrl: pageLink(scope.organizationId, workspaceId, `receiving/${insp.grnId}`), metadata: { inspectionId, grnId: insp.grnId },
        });
        this.ctx.emit(workspaceId, 'scm.inspection.failed', { inspectionId, grnId: insp.grnId, poId: insp.poId, vendorId: insp.vendorId });
      }
      return { id: inspectionId, completed: done };
    });
  }

  async grnPdf(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.receiving]);
      const g = (await this.detail(tx, workspaceId, id, this.ctx.access.canSeeCost(scope))) as Record<string, unknown> & { lines: Record<string, unknown>[] };
      const org = await tx.query<{ name: string }>(`SELECT o.name FROM core_workspaces w JOIN core_organizations o ON o.id = w.organization_id WHERE w.id = $1`, [workspaceId]);
      const body = await renderDocument({
        title: 'Goods Receipt Note', number: String(g.number), organizationName: org[0]?.name ?? '', status: String(g.status),
        parties: [{ label: 'Vendor', lines: [String(g.vendorName)] }, { label: 'Received at', lines: [String(g.warehouseName), (g.receivingLocationCode as string | null) ?? ''] }],
        meta: [['Purchase order', String(g.poNumber)], ['Received', new Date(g.receivedAt as string).toISOString().slice(0, 16).replace('T', ' ')], ['Delivery note', g.deliveryNoteNo as string | null], ['Carrier', g.carrier as string | null], ['Vehicle', g.vehicleNo as string | null], ['Received by', g.receivedByName as string | null]],
        columns: [
          { key: 'desc', label: 'Item', width: 34 }, { key: 'ordered', label: 'Outstanding', width: 11, align: 'right' }, { key: 'received', label: 'Received', width: 10, align: 'right' },
          { key: 'damaged', label: 'Damaged', width: 10, align: 'right' }, { key: 'accepted', label: 'Accepted', width: 10, align: 'right' }, { key: 'batch', label: 'Batch / serials', width: 25 },
        ],
        rows: g.lines.map((l) => ({
          desc: String(l.description), ordered: fmtQty(l.outstandingQty as number), received: fmtQty(l.receivedQty as number), damaged: fmtQty(l.damagedQty as number),
          accepted: fmtQty(l.acceptedQty as number), batch: [l.batchNo, ((l.serialNos as string[] | null) ?? []).slice(0, 20).join(', ')].filter(Boolean).join(' · '),
        })),
        sections: [{ heading: 'Notes', body: g.notes as string | null }],
        qrPayload: `zinx:grn:${id}`,
      });
      return { fileName: `${String(g.number)}.pdf`, body };
    });
  }

  // --- Purchase returns -------------------------------------------------------------------
  async listReturns(actor: Actor, workspaceId: string, query: { status?: string; vendorId?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.requireAny(scope, [S.returns]);
      const page = pageFrom(query);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.status, r.reason, r.resolution, r.vendor_id AS "vendorId", v.name AS "vendorName", r.po_id AS "poId", po.number AS "poNumber",
                r.grn_id AS "grnId", g.number AS "grnNumber", ${cost ? 'r.total::float' : 'NULL::float'} AS total, r.dispatched_at AS "dispatchedAt",
                r.created_at AS "createdAt", count(*) OVER()::int AS "totalCount"
           FROM scm_purchase_returns r JOIN scm_vendors v ON v.id = r.vendor_id LEFT JOIN scm_purchase_orders po ON po.id = r.po_id
           LEFT JOIN scm_goods_receipts g ON g.id = r.grn_id
          WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.status = $2) AND ($3::uuid IS NULL OR r.vendor_id = $3)
          ORDER BY r.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [workspaceId, query.status ?? null, query.vendorId ?? null],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  /** Damaged or rejected receipt lines that have not been sent back (or put on a return) yet. */
  async returnCandidates(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.requireAny(scope, [S.returns]);
      const cost = this.ctx.access.canSeeCost(scope);
      return tx.query(
        `SELECT * FROM (
           SELECT l.id AS "grnLineId", l.po_line_id AS "poLineId", g.id AS "grnId", g.number AS "grnNumber", g.po_id AS "poId", po.number AS "poNumber",
                  g.vendor_id AS "vendorId", v.name AS "vendorName", g.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                  l.item_id AS "itemId", i.sku, i.name AS "itemName", l.location_id AS "locationId", l.batch_id AS "batchId",
                  CASE WHEN l.damaged_qty > 0 THEN 'damaged' ELSE 'quarantined' END AS bucket,
                  CASE WHEN l.damaged_qty > 0 THEN 'damaged' ELSE 'quality' END AS reason,
                  ${cost ? 'l.unit_cost::float' : 'NULL::float'} AS "unitCost", g.received_at AS "receivedAt",
                  (((l.damaged_qty + l.rejected_qty) - l.returned_qty) * pl.conversion_factor
                    - coalesce((SELECT sum(rl.quantity) FROM scm_return_lines rl JOIN scm_purchase_returns r ON r.id = rl.return_id
                                 WHERE rl.grn_line_id = l.id AND r.status IN ('draft','pending_approval','approved')), 0))::float AS quantity
             FROM scm_grn_lines l JOIN scm_goods_receipts g ON g.id = l.grn_id JOIN scm_po_lines pl ON pl.id = l.po_line_id
             JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id JOIN scm_warehouses w ON w.id = g.warehouse_id
             JOIN scm_items i ON i.id = l.item_id
            WHERE g.workspace_id = $1 AND g.status IN ('completed','pending_inspection') AND l.item_id IS NOT NULL
         ) c WHERE c.quantity > 0 ORDER BY c."receivedAt" DESC LIMIT 200`,
        [workspaceId],
      );
    });
  }

  async getReturn(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.requireAny(scope, [S.returns]);
      return this.returnDetail(tx, workspaceId, id, null);
    });
  }

  async returnDetail(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<Record<string, unknown> & { vendorId: string }>(
      `SELECT r.id, r.number, r.status, r.reason, r.resolution, r.vendor_id AS "vendorId", v.name AS "vendorName", r.po_id AS "poId", po.number AS "poNumber",
              r.grn_id AS "grnId", g.number AS "grnNumber", r.warehouse_id AS "warehouseId", w.name AS "warehouseName", r.total::float AS total,
              r.dispatched_at AS "dispatchedAt", r.carrier, r.tracking_no AS "trackingNo", r.credit_note_no AS "creditNoteNo",
              r.credit_amount::float AS "creditAmount", r.refund_amount::float AS "refundAmount", r.refund_status AS "refundStatus",
              r.replacement_po_id AS "replacementPoId", r.notes, r.approval_request_id AS "approvalRequestId", r.created_at AS "createdAt"
         FROM scm_purchase_returns r JOIN scm_vendors v ON v.id = r.vendor_id JOIN scm_warehouses w ON w.id = r.warehouse_id
         LEFT JOIN scm_purchase_orders po ON po.id = r.po_id LEFT JOIN scm_goods_receipts g ON g.id = r.grn_id
        WHERE r.id = $1 AND r.workspace_id = $2`,
      [id, workspaceId],
    );
    const r = rows[0];
    if (!r || (vendorId && r.vendorId !== vendorId)) throw new NotFoundError('Purchase return', id);
    const lines = await tx.query(
      `SELECT l.id, l.item_id AS "itemId", i.sku, i.name AS "itemName", l.bucket, l.location_id AS "locationId", loc.full_code AS "locationCode",
              l.batch_id AS "batchId", b.batch_no AS "batchNo", l.serial_nos AS "serialNos", l.quantity::float AS quantity,
              l.unit_cost::float AS "unitCost", l.line_total::float AS "lineTotal", l.note, l.grn_line_id AS "grnLineId", l.po_line_id AS "poLineId"
         FROM scm_return_lines l JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_locations loc ON loc.id = l.location_id
         LEFT JOIN scm_batches b ON b.id = l.batch_id WHERE l.return_id = $1 ORDER BY i.sku`,
      [id],
    );
    return { ...r, lines };
  }

  async createReturn(actor: Actor, workspaceId: string, input: z.infer<typeof returnBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.require(scope, S.returns, AccessLevel.WRITE);
      const vendor = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.vendorId, workspaceId]);
      if (vendor.length === 0) throw new ValidationError({ vendorId: 'Unknown vendor' });
      if (input.poId) {
        const po = await tx.query<{ vendorId: string }>(`SELECT vendor_id AS "vendorId" FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2`, [input.poId, workspaceId]);
        if (po[0]?.vendorId !== input.vendorId) throw new ValidationError({ poId: 'The PO belongs to a different vendor' });
      }
      if (input.grnId) {
        const g = await tx.query<{ vendorId: string; status: string }>(`SELECT vendor_id AS "vendorId", status FROM scm_goods_receipts WHERE id = $1 AND workspace_id = $2`, [input.grnId, workspaceId]);
        if (g[0]?.vendorId !== input.vendorId) throw new ValidationError({ grnId: 'The receipt belongs to a different vendor' });
        if (!['completed', 'pending_inspection'].includes(g[0].status)) throw new ConflictError('GRN_STATE', 'Only posted receipts can be returned against');
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'purchase_return', scope.settings.prefixes);
      let total = 0;
      const lines = [];
      for (const [index, l] of input.lines.entries()) {
        const item = await itemTracking(tx, workspaceId, l.itemId);
        if (item.trackSerial && (l.serialNos?.length ?? 0) !== l.quantity) throw new ValidationError({ [`lines.${index}.serialNos`]: `${item.sku} is serial-tracked; list the ${l.quantity} serial number(s) being returned` });
        if (item.trackBatch && !l.batchId) throw new ValidationError({ [`lines.${index}.batchId`]: `${item.sku} is batch-tracked; choose the batch` });
        let unitCost = item.averageCost;
        if (l.grnLineId) {
          const gl = await tx.query<{ unitCost: number | null; itemId: string | null; returnable: number; poLineId: string; factor: number }>(
            `SELECT l.unit_cost::float AS "unitCost", l.item_id AS "itemId", pl.conversion_factor::float AS factor, l.po_line_id AS "poLineId",
                    ((l.received_qty - l.returned_qty) * pl.conversion_factor)::float AS returnable
               FROM scm_grn_lines l JOIN scm_po_lines pl ON pl.id = l.po_line_id WHERE l.id = $1 AND ($2::uuid IS NULL OR l.grn_id = $2)`,
            [l.grnLineId, input.grnId ?? null],
          );
          const g = gl[0];
          if (!g || g.itemId !== l.itemId) throw new ValidationError({ [`lines.${index}.grnLineId`]: 'That receipt line does not match the item' });
          const pending = await tx.query<{ q: number }>(
            `SELECT coalesce(sum(rl.quantity), 0)::float AS q FROM scm_return_lines rl JOIN scm_purchase_returns r ON r.id = rl.return_id
              WHERE rl.grn_line_id = $1 AND r.status IN ('draft','pending_approval','approved')`,
            [l.grnLineId],
          );
          if (l.quantity + (pending[0]?.q ?? 0) > g.returnable + 1e-9) throw new ConflictError('RETURN_EXCEEDS_RECEIPT', `Line ${index + 1}: only ${qty(g.returnable - (pending[0]?.q ?? 0))} can still be returned`);
          unitCost = g.unitCost ?? unitCost;
          l.poLineId ??= g.poLineId;
        }
        if (!l.locationId) l.locationId = await this.returnSourceBin(tx, input.warehouseId, l, index);
        const lineTotal = money(unitCost * l.quantity);
        total += lineTotal;
        lines.push({ ...l, unitCost, lineTotal });
      }
      await tx.query(
        `INSERT INTO scm_purchase_returns (id, organization_id, workspace_id, number, vendor_id, po_id, grn_id, warehouse_id, reason, resolution, status, total, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11,$12,$13)`,
        [id, scope.organizationId, workspaceId, number, input.vendorId, input.poId ?? null, input.grnId ?? null, input.warehouseId, input.reason, input.resolution, money(total), input.notes ?? null, actor.userId],
      );
      await bulkInsert(
        tx,
        'scm_return_lines',
        ['id', 'return_id', 'grn_line_id', 'po_line_id', 'item_id', 'bucket', 'location_id', 'batch_id', 'serial_nos', 'quantity', 'unit_cost', 'line_total', 'note'],
        lines.map((l) => [randomUUID(), id, l.grnLineId ?? null, l.poLineId ?? null, l.itemId, l.bucket, l.locationId ?? null, l.batchId ?? null, l.serialNos ?? [], l.quantity, l.unitCost, l.lineTotal, l.note ?? null]),
      );
      await auditOf(tx, scope, 'purchase_return', id, 'created', { vendorId: input.vendorId, total, reason: input.reason }, number);
      if (input.submit) await this.submitReturnTx(tx, scope, id);
      return { id, number };
    });
  }

  async submitReturn(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.require(scope, S.returns, AccessLevel.WRITE);
      return this.submitReturnTx(tx, scope, id);
    });
  }

  private async submitReturnTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<{ number: string; status: string; total: number; reason: string; vendorName: string }>(
      `SELECT r.number, r.status, r.total::float AS total, r.reason, v.name AS "vendorName" FROM scm_purchase_returns r JOIN scm_vendors v ON v.id = r.vendor_id
        WHERE r.id = $1 AND r.workspace_id = $2 FOR UPDATE OF r`,
      [id, scope.workspaceId],
    );
    const r = rows[0];
    if (!r) throw new NotFoundError('Purchase return', id);
    if (!['draft', 'rejected'].includes(r.status)) throw new ConflictError('RETURN_STATE', `Return ${r.number} is ${r.status}`);
    await tx.query(`UPDATE scm_purchase_returns SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.purchaseReturn, entityId: id, entityRef: r.number,
      title: `${r.number}: return to ${r.vendorName}`, amount: r.total, currency: scope.settings.baseCurrency, context: { reason: r.reason },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `returns/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_purchase_returns SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'purchase_return', id, 'submitted', {}, r.number);
    return { id, status: result.status === 'approved' ? 'approved' : 'pending_approval' };
  }

  readonly onReturnDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const status = outcome === 'approved' ? 'approved' : outcome === 'rejected' ? 'rejected' : 'draft';
    const rows = await tx.query<{ number: string; organizationId: string }>(
      `UPDATE scm_purchase_returns SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1 RETURNING number, organization_id AS "organizationId"`,
      [request.entityId, status, request.id],
    );
    if (rows[0]) {
      await audit(tx, { organizationId: rows[0].organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId }, entity: 'purchase_return', entityId: request.entityId, entityRef: rows[0].number, action: outcome, data: { comment } });
    }
  };

  /** Physically ships goods back: stock leaves its bucket, serials are marked returned_to_vendor. */
  /** Stock is held per bin, so a return line without one ships from the receipt's bin or the only bin holding enough. */
  private async returnSourceBin(
    tx: SqlExecutor,
    warehouseId: string,
    line: { grnLineId?: string | null; itemId: string; bucket: 'on_hand' | 'quarantined' | 'damaged'; batchId?: string | null; quantity: number },
    index: number,
  ): Promise<string | null> {
    if (line.grnLineId) {
      const gl = await tx.query<{ locationId: string | null }>(`SELECT location_id AS "locationId" FROM scm_grn_lines WHERE id = $1`, [line.grnLineId]);
      if (gl[0]?.locationId) return gl[0].locationId;
    }
    const free = line.bucket === 'on_hand' ? 'b.on_hand - b.reserved' : `b.${line.bucket}`;
    const bins = await tx.query<{ locationId: string | null; q: number }>(
      `SELECT b.location_id AS "locationId", (${free})::float AS q FROM scm_stock_balances b
        WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.batch_id IS NOT DISTINCT FROM $3 AND (${free}) > 0 ORDER BY q DESC`,
      [line.itemId, warehouseId, line.batchId ?? null],
    );
    const enough = bins.filter((b) => b.q + 1e-9 >= line.quantity);
    if (enough.length === 1 || (enough.length > 1 && bins.length === 1)) return enough[0]!.locationId;
    if (enough.length === 0) {
      throw new ConflictError('INSUFFICIENT_STOCK', `Line ${index + 1}: no single bin holds ${line.quantity} ${line.bucket.replace('_', ' ')} unit(s) to return`);
    }
    throw new ValidationError({ [`lines.${index}.locationId`]: 'This item is held in several bins; choose the bin to return from' });
  }

  async dispatchReturn(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof returnDispatchBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.require(scope, S.returns, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string; status: string; warehouseId: string; vendorId: string; poId: string | null }>(
        `SELECT number, status, warehouse_id AS "warehouseId", vendor_id AS "vendorId", po_id AS "poId" FROM scm_purchase_returns WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const r = rows[0];
      if (!r) throw new NotFoundError('Purchase return', id);
      if (r.status !== 'approved') throw new ConflictError('RETURN_STATE', 'Only approved returns can be dispatched');
      const lines = await tx.query<{ id: string; itemId: string; bucket: 'on_hand' | 'quarantined' | 'damaged'; locationId: string | null; batchId: string | null; serialNos: string[] | null; quantity: number; grnLineId: string | null; poLineId: string | null }>(
        `SELECT id, item_id AS "itemId", bucket, location_id AS "locationId", batch_id AS "batchId", serial_nos AS "serialNos", quantity::float AS quantity,
                grn_line_id AS "grnLineId", po_line_id AS "poLineId" FROM scm_return_lines WHERE return_id = $1`,
        [id],
      );
      const movements: Movement[] = [];
      for (const l of lines) {
        movements.push({
          itemId: l.itemId, warehouseId: r.warehouseId, locationId: l.locationId, batchId: l.batchId, bucket: l.bucket, quantity: -l.quantity,
          movementType: 'purchase_return', reasonCode: 'return_to_vendor', reason: `Returned to vendor on ${r.number}`, sourceType: 'purchase_return',
          sourceId: id, sourceLineId: l.id, sourceRef: r.number, serialNos: l.serialNos,
        });
        if (l.serialNos?.length) {
          const expect = l.bucket === 'on_hand' ? ['in_stock'] : l.bucket === 'quarantined' ? ['quarantined'] : ['damaged'];
          await upsertSerials(tx, workspaceId, l.itemId, l.serialNos, { status: 'returned_to_vendor', warehouseId: null, sourceRef: r.number, expect });
        }
        if (l.poLineId) {
          const f = await tx.query<{ factor: number }>(`SELECT conversion_factor::float AS factor FROM scm_po_lines WHERE id = $1 FOR UPDATE`, [l.poLineId]);
          const poQty = qty(l.quantity / (f[0]?.factor ?? 1));
          // Accepted goods sent back are no longer billable; rejected ones never were.
          await tx.query(
            `UPDATE scm_po_lines SET returned_qty = returned_qty + $2, accepted_qty = greatest(accepted_qty - CASE WHEN $3 THEN $2 ELSE 0 END, 0) WHERE id = $1`,
            [l.poLineId, poQty, l.bucket === 'on_hand'],
          );
          if (l.grnLineId) await tx.query(`UPDATE scm_grn_lines SET returned_qty = returned_qty + $2 WHERE id = $1`, [l.grnLineId, poQty]);
        }
      }
      await this.ctx.ledger.post(tx, scopePostContext(scope, id), movements);
      await tx.query(`UPDATE scm_purchase_returns SET status = 'dispatched', dispatched_at = now(), carrier = $2, tracking_no = $3, notes = concat_ws(E'\\n', notes, $4::text), updated_at = now() WHERE id = $1`, [id, input.carrier ?? null, input.trackingNo ?? null, input.note ?? null]);
      if (r.poId) await this.pos.refreshStatus(tx, r.poId);
      await auditOf(tx, scope, 'purchase_return', id, 'dispatched', input, r.number);
      const users = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [r.vendorId]);
      await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), {
        workspaceId, kind: 'vendor.return.dispatched', title: `Return ${r.number} is on its way back`, body: [input.carrier, input.trackingNo].filter(Boolean).join(' · '),
        actionUrl: `/vendor/returns/${id}`, metadata: { returnId: id },
      });
      return { id, status: 'dispatched' };
    });
  }

  async closeReturn(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof returnCloseBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.require(scope, S.returns, AccessLevel.UPDATE);
      const rows = await tx.query<{ number: string; status: string; resolution: string }>(`SELECT number, status, resolution FROM scm_purchase_returns WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      const r = rows[0];
      if (!r) throw new NotFoundError('Purchase return', id);
      if (r.status !== 'dispatched') throw new ConflictError('RETURN_STATE', 'Only dispatched returns can be closed');
      if (r.resolution === 'credit_note' && !input.creditNoteNo) throw new ValidationError({ creditNoteNo: 'Enter the vendor credit note number' });
      if (input.replacementPoId) {
        const po = await tx.query(`SELECT 1 AS x FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2`, [input.replacementPoId, workspaceId]);
        if (po.length === 0) throw new ValidationError({ replacementPoId: 'Unknown purchase order' });
      }
      await tx.query(
        `UPDATE scm_purchase_returns SET status = 'closed', credit_note_no = $2, credit_amount = $3, refund_amount = $4, refund_status = $5, replacement_po_id = $6,
                notes = concat_ws(E'\\n', notes, $7::text), updated_at = now() WHERE id = $1`,
        [id, input.creditNoteNo ?? null, input.creditAmount ?? null, input.refundAmount ?? null, input.refundStatus ?? null, input.replacementPoId ?? null, input.note ?? null],
      );
      await auditOf(tx, scope, 'purchase_return', id, 'closed', input, r.number);
    });
  }

  async cancelReturn(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.require(scope, S.returns, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string }>(`UPDATE scm_purchase_returns SET status = 'cancelled', notes = concat_ws(E'\\n', notes, $3::text), updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status IN ('draft','pending_approval','approved','rejected') RETURNING number`, [id, workspaceId, `Cancelled: ${reason}`]);
      if (!rows[0]) throw new ConflictError('RETURN_STATE', 'Dispatched returns cannot be cancelled');
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.purchaseReturn, id, actor.userId, reason);
      await auditOf(tx, scope, 'purchase_return', id, 'cancelled', { reason }, rows[0].number);
    });
  }

  async returnPdf(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.returns);
      this.ctx.access.requireAny(scope, [S.returns]);
      const r = (await this.returnDetail(tx, workspaceId, id, null)) as Record<string, unknown> & { lines: Record<string, unknown>[] };
      const org = await tx.query<{ name: string }>(`SELECT o.name FROM core_workspaces w JOIN core_organizations o ON o.id = w.organization_id WHERE w.id = $1`, [workspaceId]);
      const body = await renderDocument({
        title: 'Return to Vendor', number: String(r.number), organizationName: org[0]?.name ?? '', status: String(r.status),
        parties: [{ label: 'Vendor', lines: [String(r.vendorName)] }, { label: 'Ship from', lines: [String(r.warehouseName)] }],
        meta: [['Reason', String(r.reason).replace(/_/g, ' ')], ['Resolution', String(r.resolution).replace(/_/g, ' ')], ['PO', r.poNumber as string | null], ['GRN', r.grnNumber as string | null], ['Carrier', r.carrier as string | null], ['Tracking', r.trackingNo as string | null]],
        columns: [{ key: 'item', label: 'Item', width: 40 }, { key: 'qty', label: 'Qty', width: 10, align: 'right' }, { key: 'batch', label: 'Batch / serials', width: 30 }, { key: 'total', label: 'Value', width: 15, align: 'right' }],
        rows: r.lines.map((l) => ({ item: `${String(l.sku)} · ${String(l.itemName)}`, qty: fmtQty(l.quantity as number), batch: [l.batchNo, ((l.serialNos as string[] | null) ?? []).join(', ')].filter(Boolean).join(' · '), total: fmtMoney(l.lineTotal as number, null) })),
        totals: [['Total', fmtMoney(r.total as number, null)]],
        sections: [{ heading: 'Notes', body: r.notes as string | null }],
        qrPayload: `zinx:rtv:${id}`,
      });
      return { fileName: `${String(r.number)}.pdf`, body };
    });
  }

  /** Requester / receiver lookup for notifications. */
  async receiverUser(tx: SqlExecutor, employeeId: string | null) {
    return employeeUserId(tx, employeeId);
  }

  systemContext(tx: SqlExecutor, workspaceId: string, actor: AuditActor) {
    return systemPostContext(tx, workspaceId, actor);
  }
}
