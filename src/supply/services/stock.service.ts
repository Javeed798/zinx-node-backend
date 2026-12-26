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
import { loadSettings, type SupplyScope } from '../access.js';
import { APPROVAL_TYPES, audit, type AuditActor, contains, money, nextNumber, num, paged, pageFrom, Params, qrToken, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import type { Movement, PostContext, ReasonCode } from '../ledger.js';
import { upsertSerials } from '../ledger.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const quantity = z.coerce.number().refine((v) => Number.isFinite(v) && v !== 0, 'Quantity must be non-zero');
const positive = z.coerce.number().positive().max(1e9);
const serials = z.array(z.string().trim().min(1).max(120)).max(5000).optional();

export const ADJUSTMENT_REASONS = ['opening', 'correction', 'damage', 'loss', 'theft', 'found', 'expiry', 'write_off', 'count_variance', 'quality', 'other'] as const;

export const adjustmentBody = z.object({
  warehouseId: uuid,
  reasonCode: z.enum(ADJUSTMENT_REASONS),
  reason: z.string().trim().min(3).max(2000),
  submit: z.boolean().default(false),
  lines: z
    .array(
      z.object({
        itemId: uuid,
        locationId: optUuid,
        batchId: optUuid,
        bucket: z.enum(['on_hand', 'quarantined', 'damaged']).default('on_hand'),
        qtyDelta: quantity,
        unitCost: z.coerce.number().min(0).nullable().optional(),
        serialNos: serials,
        note: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .min(1)
    .max(500),
});

export const transferBody = z.object({
  kind: z.enum(['warehouse', 'branch', 'office', 'department', 'location']).default('warehouse'),
  fromWarehouseId: uuid,
  toWarehouseId: uuid,
  toDepartmentId: optUuid,
  requiredBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  submit: z.boolean().default(false),
  lines: z
    .array(
      z.object({
        itemId: uuid,
        batchId: optUuid,
        fromLocationId: optUuid,
        toLocationId: optUuid,
        requestedQty: positive,
        serialNos: serials,
      }),
    )
    .min(1)
    .max(500),
});

export const dispatchBody = z.object({
  carrier: z.string().trim().max(120).nullable().optional(),
  trackingNo: z.string().trim().max(120).nullable().optional(),
  lines: z.array(z.object({ lineId: uuid, dispatchedQty: z.coerce.number().min(0), fromLocationId: optUuid, serialNos: serials })).min(1),
});

export const receiveTransferBody = z.object({
  closeShortage: z.boolean().default(false),
  shortageReason: z.string().trim().max(500).nullable().optional(),
  lines: z
    .array(z.object({ lineId: uuid, receivedQty: z.coerce.number().min(0), damagedQty: z.coerce.number().min(0).default(0), toLocationId: optUuid }))
    .min(1),
});

export const countBody = z.object({
  warehouseId: uuid,
  locationId: optUuid,
  categoryId: optUuid,
  kind: z.enum(['cycle', 'full', 'spot']).default('cycle'),
  blind: z.boolean().default(true),
  scheduledFor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  itemIds: z.array(uuid).max(2000).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export const countRecordBody = z.object({
  lines: z
    .array(
      z.object({
        lineId: optUuid,
        itemId: optUuid,
        locationId: optUuid,
        batchId: optUuid,
        countedQty: z.coerce.number().min(0),
        note: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export const issueBody = z.object({
  warehouseId: uuid,
  issueType: z.enum(['requisition', 'consumable', 'project', 'department', 'work_order', 'maintenance', 'other']).default('consumable'),
  sourceType: z.string().trim().max(40).nullable().optional(),
  sourceId: optUuid,
  sourceRef: z.string().trim().max(120).nullable().optional(),
  recipientEmployeeId: optUuid,
  departmentId: optUuid,
  notes: z.string().trim().max(2000).nullable().optional(),
  lines: z.array(z.object({ itemId: uuid, requestedQty: positive, locationId: optUuid, batchId: optUuid, reservationId: optUuid })).min(1).max(500),
});

export const pickBody = z.object({
  lines: z.array(z.object({ lineId: uuid, pickedQty: z.coerce.number().min(0), locationId: optUuid, batchId: optUuid, serialNos: serials })).min(1),
});

export const reservationBody = z.object({
  itemId: uuid,
  warehouseId: uuid,
  quantity: positive,
  sourceType: z.enum(['employee_request', 'project', 'department', 'work_order', 'manual']).default('manual'),
  sourceRef: z.string().trim().max(120).nullable().optional(),
  departmentId: optUuid,
  employeeId: optUuid,
  projectRef: z.string().trim().max(120).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const binMoveBody = z.object({
  itemId: uuid,
  warehouseId: uuid,
  fromLocationId: optUuid,
  toLocationId: optUuid,
  batchId: optUuid,
  quantity: positive,
  serialNos: serials,
  reason: z.string().trim().min(1).max(500).default('Putaway'),
});

export const ledgerQuery = z.object({
  itemId: uuid.optional(),
  warehouseId: uuid.optional(),
  movementType: z.string().max(40).optional(),
  sourceType: z.string().max(40).optional(),
  sourceId: uuid.optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const balanceQuery = z.object({
  itemId: uuid.optional(),
  warehouseId: uuid.optional(),
  locationId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  onlyAvailable: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const docListQuery = z.object({
  status: z.string().max(40).optional(),
  warehouseId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

type ItemTracking = { id: string; sku: string; name: string; trackSerial: boolean; trackBatch: boolean; itemType: string; averageCost: number; standardCost: number; isActive: boolean };

/** Loads the org + settings a background or approval-handler posting needs. */
export async function systemPostContext(tx: SqlExecutor, workspaceId: string, actor: AuditActor): Promise<PostContext> {
  const ws = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
  const settings = await loadSettings(tx, workspaceId);
  return { organizationId: ws[0]!.organizationId, workspaceId, actor, settings };
}

export function scopePostContext(scope: SupplyScope, correlationId?: string): PostContext {
  return { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, settings: scope.settings, ...(correlationId ? { correlationId } : {}) };
}

export async function itemTracking(tx: SqlExecutor, workspaceId: string, itemId: string): Promise<ItemTracking> {
  const rows = await tx.query<ItemTracking>(
    `SELECT id, sku, name, track_serial AS "trackSerial", track_batch AS "trackBatch", item_type AS "itemType",
            average_cost::float AS "averageCost", standard_cost::float AS "standardCost", is_active AS "isActive"
       FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    [itemId, workspaceId],
  );
  const item = rows[0];
  if (!item) throw new ValidationError({ itemId: 'Unknown item' });
  return item;
}

export function assertTracking(item: ItemTracking, quantity: number, batchId: string | null | undefined, serialNos: readonly string[] | null | undefined) {
  if (item.trackBatch && !batchId) throw new ValidationError({ batchId: `${item.sku} is batch-tracked; choose a batch` });
  if (item.trackSerial) {
    const count = serialNos?.length ?? 0;
    if (!Number.isInteger(Math.abs(quantity)) || count !== Math.abs(quantity)) {
      throw new ValidationError({ serialNos: `${item.sku} is serial-tracked; enter ${Math.abs(quantity)} serial number(s)` });
    }
  }
}

const ADJ_SELECT = `
  a.id, a.number, a.warehouse_id AS "warehouseId", w.name AS "warehouseName", a.reason_code AS "reasonCode", a.reason, a.status,
  a.source_type AS "sourceType", a.source_id AS "sourceId", a.total_value::float AS "totalValue",
  a.approval_request_id AS "approvalRequestId", a.posted_at AS "postedAt", a.created_at AS "createdAt",
  trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName", a.created_by AS "createdBy"`;

export class StockService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  // --- Balances & ledger ------------------------------------------------------------
  async balances(actor: Actor, workspaceId: string, query: z.infer<typeof balanceQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      this.ctx.access.requireAny(scope, [S.stock]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['b.workspace_id = $1', '(b.on_hand <> 0 OR b.reserved <> 0 OR b.quarantined <> 0 OR b.damaged <> 0 OR b.in_transit <> 0)'];
      if (query.itemId) where.push(`b.item_id = ${p.add(query.itemId)}`);
      if (query.warehouseId) where.push(`b.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.locationId) where.push(`b.location_id = ${p.add(query.locationId)}`);
      if (query.onlyAvailable === 'true') where.push('b.on_hand - b.reserved > 0');
      if (query.q) {
        const like = p.add(contains(query.q));
        where.push(`(i.name ILIKE ${like} OR i.sku ILIKE ${like} OR l.full_code ILIKE ${like} OR bt.batch_no ILIKE ${like})`);
      }
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT b.id, b.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, b.warehouse_id AS "warehouseId",
                w.name AS "warehouseName", b.location_id AS "locationId", l.full_code AS "locationCode", b.batch_id AS "batchId",
                bt.batch_no AS "batchNo", bt.expiry_date::text AS "expiryDate", b.on_hand::float AS "onHand", b.reserved::float AS reserved,
                (b.on_hand - b.reserved)::float AS available, b.quarantined::float AS quarantined, b.damaged::float AS damaged,
                b.in_transit::float AS "inTransit", ${this.ctx.access.canSeeCost(scope) ? 'b.value::float' : 'NULL::float'} AS value,
                b.last_movement_at AS "lastMovementAt", count(*) OVER()::int AS "totalCount"
           FROM scm_stock_balances b
           JOIN scm_items i ON i.id = b.item_id
           JOIN scm_uoms u ON u.id = i.stock_uom_id
           JOIN scm_warehouses w ON w.id = b.warehouse_id
           LEFT JOIN scm_locations l ON l.id = b.location_id
           LEFT JOIN scm_batches bt ON bt.id = b.batch_id
          WHERE ${where.join(' AND ')}
          ORDER BY i.name, w.name, l.full_code NULLS FIRST
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async ledgerEntries(actor: Actor, workspaceId: string, query: z.infer<typeof ledgerQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      this.ctx.access.requireAny(scope, [S.stock]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['g.workspace_id = $1'];
      if (query.itemId) where.push(`g.item_id = ${p.add(query.itemId)}`);
      if (query.warehouseId) where.push(`g.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.movementType) where.push(`g.movement_type = ${p.add(query.movementType)}`);
      if (query.sourceType) where.push(`g.source_type = ${p.add(query.sourceType)}`);
      if (query.sourceId) where.push(`g.source_id = ${p.add(query.sourceId)}`);
      if (query.from) where.push(`g.occurred_at >= ${p.add(query.from)}::date`);
      if (query.to) where.push(`g.occurred_at < (${p.add(query.to)}::date + 1)`);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT g.id, g.seq::text AS seq, g.occurred_at AS "occurredAt", g.item_id AS "itemId", i.sku, i.name AS "itemName",
                g.warehouse_id AS "warehouseId", w.name AS "warehouseName", l.full_code AS "locationCode", bt.batch_no AS "batchNo",
                g.serial_nos AS "serialNos", g.movement_type AS "movementType", g.bucket, g.quantity::float AS quantity,
                g.balance_after::float AS "balanceAfter", ${cost ? 'g.unit_cost::float' : 'NULL::float'} AS "unitCost",
                ${cost ? 'g.total_value::float' : 'NULL::float'} AS "totalValue", g.valuation_method AS "valuationMethod",
                g.reason_code AS "reasonCode", g.reason, g.source_type AS "sourceType", g.source_id AS "sourceId",
                g.source_ref AS "sourceRef", g.correlation_id AS "correlationId", g.actor_type AS "actorType",
                coalesce(trim(concat_ws(' ', u.first_name, u.last_name)), 'System') AS "actorName", count(*) OVER()::int AS "totalCount"
           FROM scm_stock_ledger g
           JOIN scm_items i ON i.id = g.item_id
           JOIN scm_warehouses w ON w.id = g.warehouse_id
           LEFT JOIN scm_locations l ON l.id = g.location_id
           LEFT JOIN scm_batches bt ON bt.id = g.batch_id
           LEFT JOIN core_users u ON u.id = g.actor_id
          WHERE ${where.join(' AND ')}
          ORDER BY g.seq DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  // --- Adjustments (opening stock, corrections, damage, loss, write-off) --------------
  /** Stock lost or found through adjustments, count differences and transit damage; values only with cost visibility. */
  async shrinkage(actor: Actor, workspaceId: string, days: number) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      this.ctx.access.requireAny(scope, [S.adjustments]);
      const cost = this.ctx.access.canSeeCost(scope);
      const val = (expr: string) => (cost ? `coalesce(${expr}, 0)::float` : 'NULL::float');
      const base = `FROM scm_stock_ledger l WHERE l.workspace_id = $1 AND l.bucket = 'on_hand'
                     AND l.movement_type IN ('adjustment','count_variance','transfer_damage') AND l.reason_code <> 'opening' AND l.occurred_at >= now() - ($2 || ' days')::interval`;
      const [byReason, byMonth, bySite, topItems, waiting] = await Promise.all([
        tx.query(
          `SELECT l.reason_code AS reason, sum(l.quantity) FILTER (WHERE l.quantity < 0)::float AS lost, sum(l.quantity) FILTER (WHERE l.quantity > 0)::float AS found,
                  ${val('-sum(l.total_value) FILTER (WHERE l.quantity < 0)')} AS "lostValue", ${val('sum(l.total_value) FILTER (WHERE l.quantity > 0)')} AS "foundValue", count(*)::int AS entries
             ${base} GROUP BY l.reason_code ORDER BY coalesce(-sum(l.total_value) FILTER (WHERE l.quantity < 0), 0) DESC`,
          [workspaceId, days],
        ),
        tx.query(
          `SELECT to_char(m, 'YYYY-MM') AS month, ${val('-sum(l.total_value) FILTER (WHERE l.quantity < 0)')} AS "lostValue", coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0), 0)::float AS lost
             FROM generate_series(date_trunc('month', CURRENT_DATE) - interval '5 months', date_trunc('month', CURRENT_DATE), interval '1 month') m
             LEFT JOIN scm_stock_ledger l ON l.workspace_id = $1 AND l.bucket = 'on_hand' AND l.movement_type IN ('adjustment','count_variance','transfer_damage')
                   AND l.reason_code <> 'opening' AND l.occurred_at >= m AND l.occurred_at < m + interval '1 month'
            GROUP BY m ORDER BY m`,
          [workspaceId],
        ),
        tx.query(
          `SELECT w.id, w.name, ${val('-sum(l.total_value) FILTER (WHERE l.quantity < 0)')} AS "lostValue", coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0), 0)::float AS lost
             ${base.replace('FROM scm_stock_ledger l', 'FROM scm_stock_ledger l JOIN scm_warehouses w ON w.id = l.warehouse_id')} GROUP BY w.id, w.name ORDER BY 3 DESC NULLS LAST, 4 DESC`,
          [workspaceId, days],
        ),
        tx.query(
          `SELECT i.id, i.name, i.sku, coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0), 0)::float AS lost, ${val('-sum(l.total_value) FILTER (WHERE l.quantity < 0)')} AS "lostValue",
                  (array_agg(l.reason_code ORDER BY l.total_value))[1] AS "mainReason"
             ${base.replace('FROM scm_stock_ledger l', 'FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id')} AND l.quantity < 0
            GROUP BY i.id, i.name, i.sku ORDER BY 5 DESC NULLS LAST, 4 DESC LIMIT 5`,
          [workspaceId, days],
        ),
        tx.query(`SELECT count(*)::int AS count FROM scm_stock_adjustments WHERE workspace_id = $1 AND status = 'pending_approval'`, [workspaceId]),
      ]);
      return { days, canSeeCost: cost, currency: scope.settings.baseCurrency, byReason, byMonth, bySite, topItems, waitingApproval: (waiting[0] as { count: number } | undefined)?.count ?? 0 };
    });
  }

  async listAdjustments(actor: Actor, workspaceId: string, query: z.infer<typeof docListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      this.ctx.access.requireAny(scope, [S.adjustments]);
      return this.listDocs(tx, workspaceId, query, 'scm_stock_adjustments a', ADJ_SELECT, 'JOIN scm_warehouses w ON w.id = a.warehouse_id LEFT JOIN core_users u ON u.id = a.created_by', 'a');
    });
  }

  private async listDocs(tx: SqlExecutor, workspaceId: string, query: z.infer<typeof docListQuery>, from: string, select: string, joins: string, alias: string) {
    const page = pageFrom(query);
    const p = new Params([workspaceId]);
    const where = [`${alias}.workspace_id = $1`];
    if (query.status) where.push(`${alias}.status = ${p.add(query.status)}`);
    if (query.warehouseId) {
      const w = p.add(query.warehouseId);
      where.push(alias === 't' ? `(t.from_warehouse_id = ${w} OR t.to_warehouse_id = ${w})` : `${alias}.warehouse_id = ${w}`);
    }
    if (query.q) where.push(`${alias}.number ILIKE ${p.add(contains(query.q))}`);
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT ${select}, count(*) OVER()::int AS "totalCount" FROM ${from} ${joins}
        WHERE ${where.join(' AND ')} ORDER BY ${alias}.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      p.values,
    );
    return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
  }

  async getAdjustment(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      this.ctx.access.requireAny(scope, [S.adjustments]);
      return this.adjustmentDetail(tx, scope, id);
    });
  }

  private async adjustmentDetail(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT ${ADJ_SELECT} FROM scm_stock_adjustments a JOIN scm_warehouses w ON w.id = a.warehouse_id LEFT JOIN core_users u ON u.id = a.created_by
        WHERE a.id = $1 AND a.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const doc = rows[0];
    if (!doc) throw new NotFoundError('Stock adjustment', id);
    const lines = await tx.query(
      `SELECT al.id, al.item_id AS "itemId", i.sku, i.name AS "itemName", al.location_id AS "locationId", l.full_code AS "locationCode",
              al.batch_id AS "batchId", bt.batch_no AS "batchNo", al.bucket, al.qty_delta::float AS "qtyDelta",
              ${this.ctx.access.canSeeCost(scope) ? 'al.unit_cost::float' : 'NULL::float'} AS "unitCost", al.serial_nos AS "serialNos", al.note
         FROM scm_stock_adjustment_lines al JOIN scm_items i ON i.id = al.item_id
         LEFT JOIN scm_locations l ON l.id = al.location_id LEFT JOIN scm_batches bt ON bt.id = al.batch_id
        WHERE al.adjustment_id = $1 ORDER BY i.name`,
      [id],
    );
    return { ...doc, totalValue: this.ctx.access.canSeeCost(scope) ? doc.totalValue : null, lines };
  }

  async createAdjustment(actor: Actor, workspaceId: string, input: z.infer<typeof adjustmentBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      this.ctx.access.require(scope, S.adjustments, AccessLevel.WRITE);
      const wh = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.warehouseId, workspaceId]);
      if (wh.length === 0) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'adjustment', scope.settings.prefixes);
      let total = 0;
      for (const [index, line] of input.lines.entries()) {
        const item = await itemTracking(tx, workspaceId, line.itemId);
        if (item.itemType === 'service') throw new ValidationError({ [`lines.${index}.itemId`]: `${item.sku} is a service` });
        assertTracking(item, line.qtyDelta, line.batchId, line.serialNos);
        if (input.reasonCode === 'opening' && line.qtyDelta < 0) throw new ValidationError({ [`lines.${index}.qtyDelta`]: 'Opening stock must be positive' });
        total += line.qtyDelta * num(line.unitCost ?? (item.averageCost || item.standardCost));
      }
      await tx.query(
        `INSERT INTO scm_stock_adjustments (id, organization_id, workspace_id, number, warehouse_id, reason_code, reason, status, total_value, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9)`,
        [id, scope.organizationId, workspaceId, number, input.warehouseId, input.reasonCode, input.reason, money(total), actor.userId],
      );
      await bulkInsert(
        tx,
        'scm_stock_adjustment_lines',
        ['id', 'adjustment_id', 'item_id', 'location_id', 'batch_id', 'bucket', 'qty_delta', 'unit_cost', 'serial_nos', 'note'],
        input.lines.map((line) => [randomUUID(), id, line.itemId, line.locationId ?? null, line.batchId ?? null, line.bucket, qty(line.qtyDelta), line.unitCost ?? null, line.serialNos ?? [], line.note ?? null]),
      );
      await auditOf(tx, scope, 'stock_adjustment', id, 'created', { reasonCode: input.reasonCode, lines: input.lines.length }, number);
      if (input.submit) await this.submitAdjustmentTx(tx, scope, id);
      return { id, number };
    });
  }

  async submitAdjustment(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      this.ctx.access.require(scope, S.adjustments, AccessLevel.WRITE);
      return this.submitAdjustmentTx(tx, scope, id);
    });
  }

  private async submitAdjustmentTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<{ number: string; status: string; totalValue: number; reasonCode: string; createdBy: string; warehouseId: string }>(
      `SELECT number, status, total_value::float AS "totalValue", reason_code AS "reasonCode", created_by AS "createdBy", warehouse_id AS "warehouseId"
         FROM scm_stock_adjustments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const adj = rows[0];
    if (!adj) throw new NotFoundError('Stock adjustment', id);
    if (adj.status !== 'draft') throw new ConflictError('ADJUSTMENT_STATE', `This adjustment is ${adj.status}`);
    await tx.query(`UPDATE scm_stock_adjustments SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      entityType: APPROVAL_TYPES.adjustment,
      entityId: id,
      entityRef: adj.number,
      title: `Stock adjustment ${adj.number}`,
      amount: Math.abs(adj.totalValue),
      currency: scope.settings.baseCurrency,
      context: { reasonCode: adj.reasonCode, warehouseId: adj.warehouseId, signedValue: adj.totalValue },
      requestedBy: scope.userId,
      requesterEmployeeId: scope.selfEmployeeId,
      actionUrl: pageLink(scope.organizationId, scope.workspaceId, `adjustments/${id}`),
    });
    if (result.status === 'pending') {
      await tx.query(`UPDATE scm_stock_adjustments SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    }
    await auditOf(tx, scope, 'stock_adjustment', id, 'submitted', { approval: result.status }, adj.number);
    return { id, status: result.status === 'approved' ? 'posted' : 'pending_approval' };
  }

  /** Approval handler: posts the adjustment to the ledger when finally approved. */
  readonly onAdjustmentDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null) => {
    const status = outcome === 'approved' ? 'approved' : outcome === 'returned' ? 'draft' : outcome === 'cancelled' ? 'cancelled' : 'rejected';
    await tx.query(`UPDATE scm_stock_adjustments SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1`, [request.entityId, status, request.id]);
    if (outcome === 'approved') {
      const ctx = await systemPostContext(tx, request.workspaceId, { type: actorId ? 'user' : 'system', id: actorId ?? request.requestedBy });
      await this.postAdjustmentTx(tx, ctx, request.entityId, actorId ?? request.requestedBy);
    }
  };

  async postAdjustmentTx(tx: SqlExecutor, ctx: PostContext, id: string, actorId: string) {
    const rows = await tx.query<{ number: string; status: string; warehouseId: string; reasonCode: string; reason: string }>(
      `SELECT number, status, warehouse_id AS "warehouseId", reason_code AS "reasonCode", reason
         FROM scm_stock_adjustments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, ctx.workspaceId],
    );
    const adj = rows[0];
    if (!adj) throw new NotFoundError('Stock adjustment', id);
    if (adj.status === 'posted') return;
    const lines = await tx.query<{ id: string; itemId: string; locationId: string | null; batchId: string | null; bucket: 'on_hand' | 'quarantined' | 'damaged'; qtyDelta: number; unitCost: number | null; serialNos: string[] | null }>(
      `SELECT id, item_id AS "itemId", location_id AS "locationId", batch_id AS "batchId", bucket, qty_delta::float AS "qtyDelta",
              unit_cost::float AS "unitCost", serial_nos AS "serialNos"
         FROM scm_stock_adjustment_lines WHERE adjustment_id = $1`,
      [id],
    );
    const movementType = adj.reasonCode === 'opening' ? 'opening' : adj.reasonCode === 'count_variance' ? 'count_variance' : 'adjustment';
    const posted = await this.ctx.ledger.post(
      tx,
      { ...ctx, correlationId: id },
      lines.map<Movement>((l) => ({
        itemId: l.itemId, warehouseId: adj.warehouseId, locationId: l.locationId, batchId: l.batchId, bucket: l.bucket,
        quantity: l.qtyDelta, unitCost: l.unitCost, movementType, reasonCode: adj.reasonCode as ReasonCode, reason: adj.reason,
        sourceType: 'adjustment', sourceId: id, sourceLineId: l.id, sourceRef: adj.number, serialNos: l.serialNos,
      })),
    );
    for (const l of lines) {
      if (!l.serialNos || l.serialNos.length === 0) continue;
      const lost = ['loss', 'theft'].includes(adj.reasonCode);
      await upsertSerials(tx, ctx.workspaceId, l.itemId, l.serialNos, l.qtyDelta > 0
        ? { status: l.bucket === 'on_hand' ? 'in_stock' : l.bucket === 'damaged' ? 'damaged' : 'quarantined', warehouseId: adj.warehouseId, locationId: l.locationId, batchId: l.batchId, sourceRef: adj.number, expect: ['new', 'lost', 'scrapped'] }
        : { status: lost ? 'lost' : 'scrapped', warehouseId: null, sourceRef: adj.number, expect: ['in_stock', 'damaged', 'quarantined'] });
    }
    const value = posted.reduce((s, p) => s + p.totalValue, 0);
    await tx.query(
      `UPDATE scm_stock_adjustments SET status = 'posted', posted_at = now(), posted_by = $2, total_value = $3, updated_at = now() WHERE id = $1`,
      [id, actorId, money(value)],
    );
    await audit(tx, { organizationId: ctx.organizationId, workspaceId: ctx.workspaceId, actor: ctx.actor, entity: 'stock_adjustment', entityId: id, entityRef: adj.number, action: 'posted', data: { value } });
  }

  async cancelAdjustment(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.adjustments);
      const rows = await tx.query<{ status: string; createdBy: string; number: string }>(
        `SELECT status, created_by AS "createdBy", number FROM scm_stock_adjustments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const adj = rows[0];
      if (!adj) throw new NotFoundError('Stock adjustment', id);
      if (!['draft', 'pending_approval'].includes(adj.status)) throw new ConflictError('ADJUSTMENT_STATE', `A ${adj.status} adjustment cannot be cancelled`);
      if (adj.createdBy !== actor.userId) this.ctx.access.require(scope, S.adjustments, AccessLevel.UPDATE);
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.adjustment, id, actor.userId, 'Cancelled by requester');
      await tx.query(`UPDATE scm_stock_adjustments SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'stock_adjustment', id, 'cancelled', {}, adj.number);
    });
  }

  // --- Reservations (allocation across bins, FEFO) ------------------------------------
  async allocate(
    tx: SqlExecutor,
    ctx: PostContext,
    input: {
      itemId: string; warehouseId: string; quantity: number; sourceType: string; sourceId: string | null; sourceRef: string | null;
      departmentId?: string | null; employeeId?: string | null; projectRef?: string | null; expiresAt?: string | null; notes?: string | null;
      createdBy: string | null; partial: boolean;
      /** Only reserve from this bin (and batch, when given). */
      at?: { locationId: string; batchId?: string | null };
    },
  ): Promise<{ reserved: number; reservations: { id: string; locationId: string | null; batchId: string | null; quantity: number }[] }> {
    const at = input.at;
    const candidates = await tx.query<{ locationId: string | null; batchId: string | null; available: number }>(
      `SELECT b.location_id AS "locationId", b.batch_id AS "batchId", (b.on_hand - b.reserved)::float AS available
         FROM scm_stock_balances b
         LEFT JOIN scm_batches bt ON bt.id = b.batch_id
         LEFT JOIN scm_locations l ON l.id = b.location_id
        WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.on_hand - b.reserved > 0
          AND (l.id IS NULL OR (l.is_pickable AND l.kind NOT IN ('quarantine','receiving')))
          AND (bt.expiry_date IS NULL OR bt.expiry_date >= CURRENT_DATE)
          ${at ? `AND b.location_id = $3 AND ($4::boolean OR b.batch_id IS NOT DISTINCT FROM $5::uuid)` : ''}
        ORDER BY bt.expiry_date NULLS LAST, l.full_code NULLS FIRST`,
      at ? [input.itemId, input.warehouseId, at.locationId, at.batchId === undefined, at.batchId ?? null] : [input.itemId, input.warehouseId],
    );
    let left = qty(input.quantity);
    const plan: { locationId: string | null; batchId: string | null; quantity: number }[] = [];
    for (const c of candidates) {
      if (left <= 0) break;
      const take = qty(Math.min(left, c.available));
      if (take <= 0) continue;
      plan.push({ locationId: c.locationId, batchId: c.batchId, quantity: take });
      left = qty(left - take);
    }
    if (left > 0 && !input.partial) {
      const item = await itemTracking(tx, ctx.workspaceId, input.itemId);
      throw new ConflictError('INSUFFICIENT_STOCK', `Only ${qty(input.quantity - left)} of ${item.sku} is available to reserve`);
    }
    if (plan.length === 0) return { reserved: 0, reservations: [] };
    const base = await nextNumber(tx, ctx.organizationId, 'reservation', {});
    const out: { id: string; locationId: string | null; batchId: string | null; quantity: number }[] = [];
    const settings = ctx.settings as PostContext['settings'] & { reservationTtlDays?: number };
    const expires = input.expiresAt ?? (settings.reservationTtlDays ? new Date(Date.now() + settings.reservationTtlDays * 86_400_000).toISOString() : null);
    for (const part of plan) out.push({ id: randomUUID(), ...part });
    await bulkInsert(
      tx,
      'scm_reservations',
      ['id', 'workspace_id', 'number', 'item_id', 'warehouse_id', 'location_id', 'batch_id', 'quantity', 'source_type', 'source_id',
        'source_ref', 'department_id', 'employee_id', 'project_ref', 'status', 'expires_at', 'notes', 'created_by'],
      out.map((part, index) => [
        part.id, ctx.workspaceId, out.length > 1 ? `${base}-${index + 1}` : base, input.itemId, input.warehouseId, part.locationId, part.batchId,
        part.quantity, input.sourceType, input.sourceId, input.sourceRef, input.departmentId ?? null, input.employeeId ?? null,
        input.projectRef ?? null, 'active', expires, input.notes ?? null, input.createdBy,
      ]),
    );
    await this.ctx.ledger.post(
      tx,
      ctx,
      out.map<Movement>((r) => ({
        itemId: input.itemId, warehouseId: input.warehouseId, locationId: r.locationId, batchId: r.batchId, bucket: 'reserved',
        quantity: r.quantity, movementType: 'reservation', reasonCode: 'reservation', reason: `Reserved for ${input.sourceRef ?? input.sourceType}`,
        sourceType: 'reservation', sourceId: r.id, sourceRef: input.sourceRef,
      })),
    );
    return { reserved: qty(input.quantity - left), reservations: out };
  }

  async releaseReservationTx(tx: SqlExecutor, ctx: PostContext, reservationId: string, status: 'released' | 'expired' | 'cancelled', reason: string) {
    const released = await this.releaseReservationsTx(tx, ctx, [reservationId], status, reason);
    const open = released.get(reservationId);
    if (open === undefined) throw new NotFoundError('Reservation', reservationId);
    return open;
  }

  /**
   * Releases many reservations of one workspace with one lock, one ledger posting and one update.
   * Returns the quantity released per found reservation (0 when it was no longer open).
   */
  async releaseReservationsTx(tx: SqlExecutor, ctx: PostContext, ids: readonly string[], status: 'released' | 'expired' | 'cancelled', reason: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (ids.length === 0) return out;
    const rows = await tx.query<{ id: string; itemId: string; warehouseId: string; locationId: string | null; batchId: string | null; open: number; number: string; status: string }>(
      `SELECT id, item_id AS "itemId", warehouse_id AS "warehouseId", location_id AS "locationId", batch_id AS "batchId",
              (quantity - fulfilled_qty - released_qty)::float AS open, number, status
         FROM scm_reservations WHERE id = ANY($1::uuid[]) AND workspace_id = $2 ORDER BY id FOR UPDATE`,
      [[...new Set(ids)], ctx.workspaceId],
    );
    const live = rows.filter((r) => ['active', 'partially_fulfilled'].includes(r.status));
    for (const r of rows) out.set(r.id, 0);
    if (live.length === 0) return out;
    const movements = live.filter((r) => r.open > 0).map((r): Movement => ({
      itemId: r.itemId, warehouseId: r.warehouseId, locationId: r.locationId, batchId: r.batchId, bucket: 'reserved', quantity: -r.open,
      movementType: 'reservation_release', reasonCode: 'reservation', reason, sourceType: 'reservation', sourceId: r.id, sourceRef: r.number,
    }));
    if (movements.length) await this.ctx.ledger.post(tx, ctx, movements);
    await tx.query(
      `UPDATE scm_reservations r SET released_qty = r.released_qty + u.qty, status = $3, updated_at = now()
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, qty) WHERE r.id = u.id`,
      [live.map((r) => r.id), live.map((r) => Math.max(r.open, 0)), status],
    );
    for (const r of live) out.set(r.id, r.open);
    return out;
  }

  async listReservations(actor: Actor, workspaceId: string, query: z.infer<typeof docListQuery> & { itemId?: string }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.reservations);
      this.ctx.access.requireAny(scope, [S.reservations]);
      const p = new Params([workspaceId]);
      const where = ['r.workspace_id = $1'];
      if (query.status) where.push(`r.status = ANY(${p.add(query.status.split(',').map((x) => x.trim()).filter(Boolean))}::text[])`);
      else where.push(`r.status IN ('active','partially_fulfilled')`);
      if (query.warehouseId) where.push(`r.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.itemId) where.push(`r.item_id = ${p.add(query.itemId)}`);
      const page = query.page === undefined ? null : pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.item_id AS "itemId", i.sku, i.name AS "itemName", r.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                l.full_code AS "locationCode", bt.batch_no AS "batchNo", r.quantity::float AS quantity, r.fulfilled_qty::float AS "fulfilledQty",
                r.released_qty::float AS "releasedQty", r.source_type AS "sourceType", r.source_id AS "sourceId", r.source_ref AS "sourceRef",
                r.status, r.expires_at AS "expiresAt", r.created_at AS "createdAt",
                trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName", count(*) OVER()::int AS "totalCount"
           FROM scm_reservations r JOIN scm_items i ON i.id = r.item_id JOIN scm_warehouses w ON w.id = r.warehouse_id
           LEFT JOIN scm_locations l ON l.id = r.location_id LEFT JOIN scm_batches bt ON bt.id = r.batch_id
           LEFT JOIN peo_employees e ON e.id = r.employee_id
          WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC${page ? ` LIMIT ${page.pageSize} OFFSET ${page.offset}` : ''}`,
        p.values,
      );
      const [summary] = await tx.query<{ holds: number; items: number; units: number; ending: number }>(
        `SELECT count(*)::int AS holds, count(DISTINCT r.item_id)::int AS items,
                coalesce(sum(r.quantity - r.fulfilled_qty - r.released_qty), 0)::float AS units,
                count(*) FILTER (WHERE r.expires_at IS NOT NULL AND r.expires_at <= now() + interval '48 hours')::int AS ending
           FROM scm_reservations r WHERE r.workspace_id = $1 AND r.status IN ('active','partially_fulfilled')`,
        [workspaceId],
      );
      const items = rows.map(({ totalCount: _t, ...r }) => r);
      const total = Number(rows[0]?.totalCount ?? 0);
      const meta = page ?? { page: 1, pageSize: total || 25, offset: 0 };
      return { ...paged(items, total, meta), summary: summary ?? { holds: 0, items: 0, units: 0, ending: 0 } };
    });
  }

  async createReservation(actor: Actor, workspaceId: string, input: z.infer<typeof reservationBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.reservations);
      this.ctx.access.require(scope, S.reservations, AccessLevel.WRITE);
      const ctx = { ...scopePostContext(scope), settings: scope.settings };
      const result = await this.allocate(tx, ctx, {
        itemId: input.itemId, warehouseId: input.warehouseId, quantity: input.quantity, sourceType: input.sourceType, sourceId: null,
        sourceRef: input.sourceRef ?? null, departmentId: input.departmentId ?? null, employeeId: input.employeeId ?? null,
        projectRef: input.projectRef ?? null, expiresAt: input.expiresAt ?? null, notes: input.notes ?? null, createdBy: actor.userId, partial: false,
      });
      await auditOf(tx, scope, 'reservation', result.reservations[0]?.id ?? null, 'created', { ...input, allocations: result.reservations.length });
      return result;
    });
  }

  async releaseReservation(actor: Actor, workspaceId: string, id: string, reason: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.reservations);
      this.ctx.access.require(scope, S.reservations, AccessLevel.UPDATE);
      const released = await this.releaseReservationTx(tx, scopePostContext(scope), id, 'released', reason?.trim() || 'Released manually');
      await auditOf(tx, scope, 'reservation', id, 'released', { released, reason });
      return { released };
    });
  }

  /** Releases expired reservations, limited to one workspace when given. */
  async expireReservations(workspaceId: string | null = null): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const due = await tx.query<{ id: string; workspaceId: string }>(
        `SELECT id, workspace_id AS "workspaceId" FROM scm_reservations
          WHERE status IN ('active','partially_fulfilled') AND expires_at IS NOT NULL AND expires_at < now()
            AND ($1::uuid IS NULL OR workspace_id = $1)
          ORDER BY expires_at LIMIT 200 FOR UPDATE SKIP LOCKED`,
        [workspaceId],
      );
      const byWorkspace = new Map<string, string[]>();
      for (const r of due) byWorkspace.set(r.workspaceId, [...(byWorkspace.get(r.workspaceId) ?? []), r.id]);
      for (const [workspaceId, ids] of byWorkspace) {
        const ctx = await systemPostContext(tx, workspaceId, { type: 'system', id: null });
        await this.releaseReservationsTx(tx, ctx, ids, 'expired', 'Reservation expired');
      }
      return due.length;
    });
  }

  // --- Bin moves / putaway ---------------------------------------------------------------
  async binMove(actor: Actor, workspaceId: string, input: z.infer<typeof binMoveBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      if (!this.ctx.access.can(scope, S.stock, AccessLevel.UPDATE) && !this.ctx.access.can(scope, S.receiving, AccessLevel.WRITE)) {
        this.ctx.access.require(scope, S.stock, AccessLevel.UPDATE);
      }
      if ((input.fromLocationId ?? null) === (input.toLocationId ?? null)) throw new ValidationError({ toLocationId: 'Choose a different bin' });
      const item = await itemTracking(tx, workspaceId, input.itemId);
      assertTracking(item, input.quantity, input.batchId, input.serialNos);
      const correlationId = randomUUID();
      const base = { itemId: input.itemId, warehouseId: input.warehouseId, batchId: input.batchId ?? null, bucket: 'on_hand' as const,
        movementType: 'bin_move' as const, reasonCode: 'putaway' as const, reason: input.reason, sourceType: 'bin_move', sourceId: correlationId,
        serialNos: input.serialNos ?? null };
      const out = await this.ctx.ledger.post(tx, scopePostContext(scope, correlationId), [{ ...base, locationId: input.fromLocationId ?? null, quantity: -input.quantity }]);
      await this.ctx.ledger.post(tx, scopePostContext(scope, correlationId), [{ ...base, locationId: input.toLocationId ?? null, quantity: input.quantity, unitCost: out[0]?.unitCost ?? null }]);
      if (input.serialNos?.length) {
        await upsertSerials(tx, workspaceId, input.itemId, input.serialNos, { status: 'in_stock', warehouseId: input.warehouseId, locationId: input.toLocationId ?? null, expect: ['in_stock'] });
      }
      await auditOf(tx, scope, 'stock', input.itemId, 'bin_move', input, item.sku);
      return { ok: true };
    });
  }

  // --- Put-away (receiving bay → shelf, then hand to waiting requests) -------------------
  async putawayQueue(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      this.ctx.access.requireAny(scope, [S.stock, S.receiving]);
      const items = await tx.query(
        `SELECT b.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, b.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                b.location_id AS "fromLocationId", l.full_code AS "fromLocationCode", b.batch_id AS "batchId", bt.batch_no AS "batchNo",
                (b.on_hand - b.reserved)::float AS quantity, i.track_serial AS "trackSerial", b.last_movement_at AS "arrivedAt",
                (SELECT coalesce(sum(rl.quantity - rl.reserved_qty - rl.issued_qty), 0)::float
                   FROM scm_requisition_lines rl JOIN scm_requisitions r ON r.id = rl.requisition_id
                  WHERE rl.item_id = b.item_id AND r.delivery_warehouse_id = b.warehouse_id AND r.workspace_id = b.workspace_id
                    AND r.status NOT IN ('draft','pending_approval','rejected','returned','cancelled','closed','fulfilled')
                    AND rl.status NOT IN ('cancelled','fulfilled') AND rl.quantity - rl.reserved_qty - rl.issued_qty > 0) AS "waitingQty",
                (SELECT b2.location_id FROM scm_stock_balances b2 JOIN scm_locations l2 ON l2.id = b2.location_id
                  WHERE b2.item_id = b.item_id AND b2.warehouse_id = b.warehouse_id AND b2.on_hand > 0 AND l2.is_pickable AND l2.is_active
                    AND l2.kind NOT IN ('receiving','quarantine','dispatch')
                  ORDER BY b2.on_hand DESC LIMIT 1) AS "suggestedLocationId"
           FROM scm_stock_balances b
           JOIN scm_locations l ON l.id = b.location_id AND l.kind = 'receiving'
           JOIN scm_items i ON i.id = b.item_id JOIN scm_warehouses w ON w.id = b.warehouse_id
           LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_batches bt ON bt.id = b.batch_id
          WHERE b.workspace_id = $1 AND b.on_hand - b.reserved > 0
          ORDER BY "waitingQty" DESC, b.last_movement_at`,
        [workspaceId],
      );
      const bins = await tx.query(
        `SELECT l.id, l.warehouse_id AS "warehouseId", l.full_code AS code, l.kind
           FROM scm_locations l JOIN scm_warehouses w ON w.id = l.warehouse_id
          WHERE w.workspace_id = $1 AND l.is_active AND l.is_pickable AND l.kind NOT IN ('receiving','quarantine','dispatch')
          ORDER BY l.full_code`,
        [workspaceId],
      );
      return { items, bins };
    });
  }

  async putaway(actor: Actor, workspaceId: string, input: z.infer<typeof binMoveBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      if (!this.ctx.access.can(scope, S.stock, AccessLevel.UPDATE) && !this.ctx.access.can(scope, S.receiving, AccessLevel.WRITE)) {
        this.ctx.access.require(scope, S.stock, AccessLevel.UPDATE);
      }
      return this.putawayTx(tx, scope, input);
    });
  }

  /**
   * Bin-to-bin move inside the caller's transaction (warehouse tasks reuse it). Serial-tracked stock picks its
   * serials from the source bin when none are given; `serveWaiting` hands freshly shelved stock to open requests.
   */
  async putawayTx(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof binMoveBody>, opts: { serveWaiting?: boolean; sourceType?: string; sourceId?: string } = {}) {
    const workspaceId = scope.workspaceId;
    {
      if ((input.fromLocationId ?? null) === (input.toLocationId ?? null)) throw new ValidationError({ toLocationId: 'Choose a different bin' });
      const item = await itemTracking(tx, workspaceId, input.itemId);
      let serialNos = input.serialNos ?? null;
      if (item.trackSerial && !serialNos?.length) {
        const found = await tx.query<{ serialNo: string }>(
          `SELECT serial_no AS "serialNo" FROM scm_serials WHERE item_id = $1 AND warehouse_id = $2 AND location_id IS NOT DISTINCT FROM $3 AND status = 'in_stock'
            ORDER BY serial_no LIMIT $4`,
          [input.itemId, input.warehouseId, input.fromLocationId ?? null, Math.ceil(input.quantity)],
        );
        serialNos = found.map((s) => s.serialNo);
      }
      assertTracking(item, input.quantity, input.batchId, serialNos ?? undefined);
      const correlationId = randomUUID();
      const ctx = scopePostContext(scope, correlationId);
      const base = { itemId: input.itemId, warehouseId: input.warehouseId, batchId: input.batchId ?? null, bucket: 'on_hand' as const,
        movementType: 'bin_move' as const, reasonCode: 'putaway' as const, reason: input.reason, sourceType: opts.sourceType ?? 'bin_move', sourceId: opts.sourceId ?? correlationId, serialNos };
      const out = await this.ctx.ledger.post(tx, ctx, [{ ...base, locationId: input.fromLocationId ?? null, quantity: -input.quantity }]);
      await this.ctx.ledger.post(tx, ctx, [{ ...base, locationId: input.toLocationId ?? null, quantity: input.quantity, unitCost: out[0]?.unitCost ?? null }]);
      if (serialNos?.length) {
        await upsertSerials(tx, workspaceId, input.itemId, serialNos, { status: 'in_stock', warehouseId: input.warehouseId, locationId: input.toLocationId ?? null, expect: ['in_stock'] });
      }
      const handed = opts.serveWaiting === false
        ? { reserved: 0, pickLists: [] as string[] }
        : await this.serveWaitingRequests(tx, ctx, input.itemId, input.warehouseId, input.quantity);
      await auditOf(tx, scope, 'stock', input.itemId, 'putaway', { ...input, handed }, item.sku);
      return { ok: true, reserved: handed.reserved, pickLists: handed.pickLists };
    }
  }

  /** Reserves freshly shelved stock for the oldest open requests and raises a pick list for each. */
  private async serveWaitingRequests(tx: SqlExecutor, ctx: PostContext, itemId: string, warehouseId: string, available: number) {
    return this.serveRequestsTx(tx, ctx, itemId, warehouseId, available);
  }

  /**
   * Serves open requisition lines from stock: oldest need first, or only the given lines (up to each line's quantity)
   * and only from one bin when `only` says so. Each served requisition gets a pick list.
   */
  async serveRequestsTx(
    tx: SqlExecutor, ctx: PostContext, itemId: string, warehouseId: string, available: number,
    only?: { lines?: { lineId: string; quantity: number }[]; at?: { locationId: string; batchId?: string | null } },
  ) {
    const lineIds = only?.lines?.map((l) => l.lineId) ?? null;
    const caps = new Map((only?.lines ?? []).map((l) => [l.lineId, l.quantity]));
    const waiting = await tx.query<{ lineId: string; requisitionId: string; number: string; open: number; employeeId: string | null; userId: string | null; departmentId: string | null }>(
      `SELECT rl.id AS "lineId", r.id AS "requisitionId", r.number, (rl.quantity - rl.reserved_qty - rl.issued_qty)::float AS open,
              r.requester_employee_id AS "employeeId", r.requester_user_id AS "userId", r.department_id AS "departmentId"
         FROM scm_requisition_lines rl JOIN scm_requisitions r ON r.id = rl.requisition_id
        WHERE rl.item_id = $1 AND r.delivery_warehouse_id = $2 AND r.workspace_id = $3
          AND r.status NOT IN ('draft','pending_approval','rejected','returned','cancelled','closed','fulfilled')
          AND rl.status NOT IN ('cancelled','fulfilled') AND rl.quantity - rl.reserved_qty - rl.issued_qty > 0
          AND ($4::uuid[] IS NULL OR rl.id = ANY($4::uuid[]))
        ORDER BY ${lineIds ? 'array_position($4::uuid[], rl.id)' : 'r.required_by NULLS LAST, r.created_at'}
        FOR UPDATE OF rl`,
      [itemId, warehouseId, ctx.workspaceId, lineIds],
    );
    let left = qty(available);
    let reserved = 0;
    const pickLists: string[] = [];
    const served = new Map<string, number>();
    for (const w of waiting) {
      if (left <= 0) break;
      const want = qty(Math.min(w.open, left, caps.get(w.lineId) ?? Infinity));
      if (want <= 0) continue;
      const result = await this.allocate(tx, ctx, {
        itemId, warehouseId, quantity: want, sourceType: 'requisition', sourceId: w.requisitionId, sourceRef: w.number,
        departmentId: w.departmentId, employeeId: w.employeeId, createdBy: ctx.actor.id, partial: true, at: only?.at,
      });
      served.set(w.lineId, result.reserved);
      if (result.reserved <= 0) break;
      left = qty(left - result.reserved);
      reserved = qty(reserved + result.reserved);
      await tx.query(`UPDATE scm_requisition_lines SET reserved_qty = reserved_qty + $2, status = 'reserved' WHERE id = $1`, [w.lineId, result.reserved]);
      const settings = await tx.query<{ prefixes: Record<string, string> }>(`SELECT prefixes FROM scm_settings WHERE workspace_id = $1`, [ctx.workspaceId]);
      const issue = await this.createIssueTx(
        tx,
        { organizationId: ctx.organizationId, workspaceId: ctx.workspaceId, userId: ctx.actor.id ?? w.userId ?? '', prefixes: settings[0]?.prefixes ?? {} },
        { warehouseId, issueType: 'requisition', sourceType: 'requisition', sourceId: w.requisitionId, sourceRef: w.number, recipientEmployeeId: w.employeeId,
          departmentId: w.departmentId, notes: 'Shelved and reserved', lines: result.reservations.map((r) => ({ itemId, requestedQty: r.quantity, locationId: r.locationId, batchId: r.batchId, reservationId: r.id })) },
        result.reservations.map(() => w.lineId),
      );
      pickLists.push(issue.number);
      await refreshRequisitionStatus(tx, w.requisitionId);
      if (w.userId) {
        await this.ctx.notifier.notify(tx, {
          userId: w.userId, workspaceId: ctx.workspaceId, kind: 'supply.requisition.arrived', title: `Items for ${w.number} are ready`,
          body: 'They are being picked for handover.', actionUrl: '/people/resources', metadata: { requisitionId: w.requisitionId },
        });
      }
    }
    return { reserved, pickLists, served };
  }

  // --- Transfers -----------------------------------------------------------------------
  async listTransfers(actor: Actor, workspaceId: string, query: z.infer<typeof docListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.requireAny(scope, [S.transfers]);
      return this.listDocs(
        tx, workspaceId, query, 'scm_stock_transfers t',
        `t.id, t.number, t.kind, t.status, t.from_warehouse_id AS "fromWarehouseId", fw.name AS "fromWarehouseName",
         t.to_warehouse_id AS "toWarehouseId", tw.name AS "toWarehouseName", t.required_by::text AS "requiredBy", t.carrier,
         t.tracking_no AS "trackingNo", t.dispatched_at AS "dispatchedAt", t.received_at AS "receivedAt", t.created_at AS "createdAt",
         (SELECT count(*)::int FROM scm_stock_transfer_lines x WHERE x.transfer_id = t.id) AS "lineCount"`,
        'JOIN scm_warehouses fw ON fw.id = t.from_warehouse_id JOIN scm_warehouses tw ON tw.id = t.to_warehouse_id', 't',
      );
    });
  }

  async getTransfer(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.requireAny(scope, [S.transfers]);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT t.id, t.number, t.kind, t.status, t.from_warehouse_id AS "fromWarehouseId", fw.name AS "fromWarehouseName",
                t.to_warehouse_id AS "toWarehouseId", tw.name AS "toWarehouseName", t.to_department_id AS "toDepartmentId",
                t.required_by::text AS "requiredBy", t.carrier, t.tracking_no AS "trackingNo", t.qr_token AS "qrToken",
                t.approval_request_id AS "approvalRequestId", t.dispatched_at AS "dispatchedAt", t.received_at AS "receivedAt",
                t.rejection_reason AS "rejectionReason", t.notes, t.created_at AS "createdAt", t.created_by AS "createdBy"
           FROM scm_stock_transfers t JOIN scm_warehouses fw ON fw.id = t.from_warehouse_id JOIN scm_warehouses tw ON tw.id = t.to_warehouse_id
          WHERE t.id = $1 AND t.workspace_id = $2`,
        [id, workspaceId],
      );
      const doc = rows[0];
      if (!doc) throw new NotFoundError('Transfer', id);
      const lines = await tx.query(
        `SELECT x.id, x.item_id AS "itemId", i.sku, i.name AS "itemName", x.batch_id AS "batchId", bt.batch_no AS "batchNo",
                x.from_location_id AS "fromLocationId", fl.full_code AS "fromLocationCode", x.to_location_id AS "toLocationId",
                tl.full_code AS "toLocationCode", x.serial_nos AS "serialNos", x.requested_qty::float AS "requestedQty",
                x.dispatched_qty::float AS "dispatchedQty", x.received_qty::float AS "receivedQty", x.damaged_qty::float AS "damagedQty",
                ${this.ctx.access.canSeeCost(scope) ? 'x.unit_cost::float' : 'NULL::float'} AS "unitCost"
           FROM scm_stock_transfer_lines x JOIN scm_items i ON i.id = x.item_id
           LEFT JOIN scm_batches bt ON bt.id = x.batch_id LEFT JOIN scm_locations fl ON fl.id = x.from_location_id
           LEFT JOIN scm_locations tl ON tl.id = x.to_location_id
          WHERE x.transfer_id = $1 ORDER BY i.name`,
        [id],
      );
      return { ...doc, lines };
    });
  }

  async createTransfer(actor: Actor, workspaceId: string, input: z.infer<typeof transferBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.require(scope, S.transfers, AccessLevel.WRITE);
      if (input.fromWarehouseId === input.toWarehouseId && !['department', 'location'].includes(input.kind)) {
        throw new ValidationError({ toWarehouseId: 'Choose a different destination warehouse' });
      }
      const whs = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM scm_warehouses WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'inactive' AND id = ANY($2::uuid[])`,
        [workspaceId, [...new Set([input.fromWarehouseId, input.toWarehouseId])]],
      );
      if ((whs[0]?.n ?? 0) !== new Set([input.fromWarehouseId, input.toWarehouseId]).size) throw new ValidationError({ toWarehouseId: 'Unknown or inactive warehouse' });
      for (const line of input.lines) {
        const item = await itemTracking(tx, workspaceId, line.itemId);
        if (item.trackSerial && line.serialNos && line.serialNos.length > 0) assertTracking(item, line.requestedQty, line.batchId, line.serialNos);
        if (item.trackBatch && !line.batchId) throw new ValidationError({ batchId: `${item.sku} is batch-tracked; choose a batch` });
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'transfer', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_stock_transfers (id, organization_id, workspace_id, number, kind, from_warehouse_id, to_warehouse_id, to_department_id,
                                          status, required_by, qr_token, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, number, input.kind, input.fromWarehouseId, input.toWarehouseId, input.toDepartmentId ?? null,
          input.requiredBy ?? null, qrToken(), input.notes ?? null, actor.userId],
      );
      await bulkInsert(
        tx,
        'scm_stock_transfer_lines',
        ['id', 'transfer_id', 'item_id', 'batch_id', 'from_location_id', 'to_location_id', 'serial_nos', 'requested_qty'],
        input.lines.map((line) => [randomUUID(), id, line.itemId, line.batchId ?? null, line.fromLocationId ?? null, line.toLocationId ?? null, line.serialNos ?? [], line.requestedQty]),
      );
      await auditOf(tx, scope, 'transfer', id, 'created', { lines: input.lines.length }, number);
      if (input.submit) await this.submitTransferTx(tx, scope, id);
      return { id, number };
    });
  }

  async submitTransfer(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.require(scope, S.transfers, AccessLevel.WRITE);
      return this.submitTransferTx(tx, scope, id);
    });
  }

  async submitTransferTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<{ number: string; status: string; fromWarehouseId: string; toWarehouseId: string; kind: string }>(
      `SELECT number, status, from_warehouse_id AS "fromWarehouseId", to_warehouse_id AS "toWarehouseId", kind
         FROM scm_stock_transfers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const t = rows[0];
    if (!t) throw new NotFoundError('Transfer', id);
    if (t.status !== 'draft') throw new ConflictError('TRANSFER_STATE', `This transfer is ${t.status.replace(/_/g, ' ')}`);
    const value = await tx.query<{ v: number }>(
      `SELECT coalesce(sum(x.requested_qty * i.average_cost), 0)::float AS v FROM scm_stock_transfer_lines x JOIN scm_items i ON i.id = x.item_id WHERE x.transfer_id = $1`,
      [id],
    );
    await tx.query(`UPDATE scm_stock_transfers SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.transfer, entityId: id,
      entityRef: t.number, title: `Stock transfer ${t.number}`, amount: money(value[0]?.v ?? 0), currency: scope.settings.baseCurrency,
      context: { kind: t.kind, fromWarehouseId: t.fromWarehouseId, toWarehouseId: t.toWarehouseId },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `transfers/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_stock_transfers SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'transfer', id, 'submitted', { approval: result.status }, t.number);
    return { id, status: result.status === 'approved' ? 'approved' : 'pending_approval' };
  }

  readonly onTransferDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, _actorId: string | null, comment: string | null) => {
    const status = outcome === 'approved' ? 'approved' : outcome === 'returned' ? 'draft' : outcome === 'cancelled' ? 'cancelled' : 'rejected';
    await tx.query(
      `UPDATE scm_stock_transfers SET status = $2, approval_request_id = $3, rejection_reason = CASE WHEN $2 = 'rejected' THEN $4 ELSE rejection_reason END, updated_at = now() WHERE id = $1`,
      [request.entityId, status, request.id, comment],
    );
    if (outcome === 'approved') {
      const t = await tx.query<{ fromWarehouseId: string; number: string }>(`SELECT from_warehouse_id AS "fromWarehouseId", number FROM scm_stock_transfers WHERE id = $1`, [request.entityId]);
      const managers = await holdersOf(tx, request.workspaceId, S.transfers, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, managers, {
        workspaceId: request.workspaceId, kind: 'supply.transfer.ready', title: `Transfer ${t[0]?.number ?? ''} is approved for dispatch`,
        body: 'Pick the items and dispatch the shipment.', actionUrl: request.actionUrl, metadata: { transferId: request.entityId },
      });
    }
  };

  async dispatchTransfer(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof dispatchBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.require(scope, S.transfers, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string; status: string; fromWarehouseId: string; toWarehouseId: string }>(
        `SELECT number, status, from_warehouse_id AS "fromWarehouseId", to_warehouse_id AS "toWarehouseId"
           FROM scm_stock_transfers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const t = rows[0];
      if (!t) throw new NotFoundError('Transfer', id);
      if (t.status !== 'approved') throw new ConflictError('TRANSFER_STATE', t.status === 'pending_approval' ? 'This transfer is waiting for approval' : `This transfer is ${t.status.replace(/_/g, ' ')}`);
      const lines = await tx.query<{ id: string; itemId: string; batchId: string | null; fromLocationId: string | null; requestedQty: number; serialNos: string[] | null }>(
        `SELECT id, item_id AS "itemId", batch_id AS "batchId", from_location_id AS "fromLocationId", requested_qty::float AS "requestedQty", serial_nos AS "serialNos"
           FROM scm_stock_transfer_lines WHERE transfer_id = $1 FOR UPDATE`,
        [id],
      );
      const byId = new Map(lines.map((l) => [l.id, l]));
      const correlationId = randomUUID();
      let any = false;
      for (const entry of input.lines) {
        const line = byId.get(entry.lineId);
        if (!line) throw new ValidationError({ lineId: 'Unknown transfer line' });
        if (entry.dispatchedQty === 0) continue;
        if (entry.dispatchedQty > line.requestedQty) throw new ValidationError({ dispatchedQty: 'Cannot dispatch more than requested' });
        const item = await itemTracking(tx, workspaceId, line.itemId);
        const serialNos = entry.serialNos ?? line.serialNos ?? null;
        assertTracking(item, entry.dispatchedQty, line.batchId, serialNos);
        const fromLocationId = entry.fromLocationId !== undefined ? entry.fromLocationId : line.fromLocationId;
        const out = await this.ctx.ledger.post(tx, scopePostContext(scope, correlationId), [{
          itemId: line.itemId, warehouseId: t.fromWarehouseId, locationId: fromLocationId, batchId: line.batchId, bucket: 'on_hand',
          quantity: -entry.dispatchedQty, movementType: 'transfer_out', reasonCode: 'transfer', reason: `Dispatched on ${t.number}`,
          sourceType: 'transfer', sourceId: id, sourceLineId: line.id, sourceRef: t.number, serialNos,
        }]);
        const unitCost = out[0]?.unitCost ?? 0;
        await this.ctx.ledger.post(tx, scopePostContext(scope, correlationId), [{
          itemId: line.itemId, warehouseId: t.toWarehouseId, locationId: null, batchId: line.batchId, bucket: 'in_transit',
          quantity: entry.dispatchedQty, unitCost, movementType: 'transfer_out', reasonCode: 'transfer', reason: `In transit on ${t.number}`,
          sourceType: 'transfer', sourceId: id, sourceLineId: line.id, sourceRef: t.number, serialNos,
        }]);
        if (serialNos?.length) {
          await upsertSerials(tx, workspaceId, line.itemId, serialNos, { status: 'in_transit', warehouseId: t.toWarehouseId, sourceRef: t.number, expect: ['in_stock'] });
        }
        await tx.query(
          `UPDATE scm_stock_transfer_lines SET dispatched_qty = $2, from_location_id = $3, unit_cost = $4, serial_nos = $5 WHERE id = $1`,
          [line.id, entry.dispatchedQty, fromLocationId, unitCost, serialNos ?? []],
        );
        any = true;
      }
      if (!any) throw new ValidationError({ lines: 'Dispatch at least one item' });
      await tx.query(
        `UPDATE scm_stock_transfers SET status = 'in_transit', dispatched_at = now(), dispatched_by = $2, carrier = $3, tracking_no = $4, updated_at = now() WHERE id = $1`,
        [id, actor.userId, input.carrier ?? null, input.trackingNo ?? null],
      );
      const receivers = await holdersOf(tx, workspaceId, S.transfers, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, receivers, {
        workspaceId, kind: 'supply.transfer.dispatched', title: `Transfer ${t.number} is on its way`, body: input.trackingNo ? `Tracking ${input.trackingNo}` : '',
        actionUrl: pageLink(scope.organizationId, workspaceId, `transfers/${id}`), metadata: { transferId: id }, actorId: actor.userId,
      });
      await auditOf(tx, scope, 'transfer', id, 'dispatched', input, t.number);
      return { id, status: 'in_transit' };
    });
  }

  async receiveTransfer(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof receiveTransferBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      this.ctx.access.require(scope, S.transfers, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string; status: string; toWarehouseId: string }>(
        `SELECT number, status, to_warehouse_id AS "toWarehouseId" FROM scm_stock_transfers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const t = rows[0];
      if (!t) throw new NotFoundError('Transfer', id);
      if (!['in_transit', 'partially_received'].includes(t.status)) throw new ConflictError('TRANSFER_STATE', `This transfer is ${t.status.replace(/_/g, ' ')}`);
      const lines = await tx.query<{ id: string; itemId: string; batchId: string | null; toLocationId: string | null; dispatched: number; received: number; damaged: number; unitCost: number; serialNos: string[] | null }>(
        `SELECT id, item_id AS "itemId", batch_id AS "batchId", to_location_id AS "toLocationId", dispatched_qty::float AS dispatched,
                received_qty::float AS received, damaged_qty::float AS damaged, coalesce(unit_cost, 0)::float AS "unitCost", serial_nos AS "serialNos"
           FROM scm_stock_transfer_lines WHERE transfer_id = $1 FOR UPDATE`,
        [id],
      );
      const byId = new Map(lines.map((l) => [l.id, l]));
      const correlationId = randomUUID();
      const ctx = scopePostContext(scope, correlationId);
      for (const entry of input.lines) {
        const line = byId.get(entry.lineId);
        if (!line) throw new ValidationError({ lineId: 'Unknown transfer line' });
        const open = qty(line.dispatched - line.received - line.damaged);
        const total = qty(entry.receivedQty + entry.damagedQty);
        if (total === 0) continue;
        if (total > open + 1e-9) throw new ValidationError({ receivedQty: `Only ${open} is still in transit on this line` });
        const toLocationId = entry.toLocationId !== undefined ? entry.toLocationId : line.toLocationId;
        const base = { itemId: line.itemId, warehouseId: t.toWarehouseId, batchId: line.batchId, sourceType: 'transfer', sourceId: id, sourceLineId: line.id, sourceRef: t.number };
        const movements: Movement[] = [{ ...base, locationId: null, bucket: 'in_transit', quantity: -total, movementType: 'transfer_in', reasonCode: 'transfer', reason: `Received on ${t.number}` }];
        if (entry.receivedQty > 0) movements.push({ ...base, locationId: toLocationId, bucket: 'on_hand', quantity: entry.receivedQty, unitCost: line.unitCost, movementType: 'transfer_in', reasonCode: 'transfer', reason: `Received on ${t.number}` });
        if (entry.damagedQty > 0) movements.push({ ...base, locationId: toLocationId, bucket: 'damaged', quantity: entry.damagedQty, unitCost: line.unitCost, movementType: 'transfer_damage', reasonCode: 'damage', reason: `Damaged in transit on ${t.number}` });
        await this.ctx.ledger.post(tx, ctx, movements);
        if (line.serialNos?.length && line.received === 0 && line.damaged === 0 && total === line.dispatched) {
          await upsertSerials(tx, workspaceId, line.itemId, line.serialNos, { status: entry.damagedQty > 0 ? 'damaged' : 'in_stock', warehouseId: t.toWarehouseId, locationId: toLocationId, expect: ['in_transit'] });
        }
        await tx.query(
          `UPDATE scm_stock_transfer_lines SET received_qty = received_qty + $2, damaged_qty = damaged_qty + $3, to_location_id = $4 WHERE id = $1`,
          [line.id, entry.receivedQty, entry.damagedQty, toLocationId],
        );
        line.received += entry.receivedQty;
        line.damaged += entry.damagedQty;
      }
      if (input.closeShortage) {
        const reason = input.shortageReason?.trim() || `Shortage written off on ${t.number}`;
        for (const line of lines) {
          const open = qty(line.dispatched - line.received - line.damaged);
          if (open <= 0) continue;
          await this.ctx.ledger.post(tx, ctx, [{
            itemId: line.itemId, warehouseId: t.toWarehouseId, locationId: null, batchId: line.batchId, bucket: 'in_transit', quantity: -open,
            movementType: 'transfer_damage', reasonCode: 'loss', reason, sourceType: 'transfer', sourceId: id, sourceLineId: line.id, sourceRef: t.number,
          }]);
          await tx.query(`UPDATE scm_stock_transfer_lines SET damaged_qty = damaged_qty + $2 WHERE id = $1`, [line.id, open]);
          line.damaged += open;
        }
      }
      const remaining = lines.reduce((s, l) => s + Math.max(0, qty(l.dispatched - l.received - l.damaged)), 0);
      const status = remaining > 0 ? 'partially_received' : 'received';
      await tx.query(
        `UPDATE scm_stock_transfers SET status = $2, received_at = CASE WHEN $2 = 'received' THEN now() ELSE received_at END, received_by = $3, updated_at = now() WHERE id = $1`,
        [id, status, actor.userId],
      );
      await auditOf(tx, scope, 'transfer', id, 'received', input, t.number);
      return { id, status };
    });
  }

  async cancelTransfer(actor: Actor, workspaceId: string, id: string, reason: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.transfers);
      const rows = await tx.query<{ status: string; number: string; createdBy: string }>(
        `SELECT status, number, created_by AS "createdBy" FROM scm_stock_transfers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const t = rows[0];
      if (!t) throw new NotFoundError('Transfer', id);
      if (!['draft', 'pending_approval', 'approved'].includes(t.status)) throw new ConflictError('TRANSFER_STATE', 'Dispatched transfers must be received (or written off), not cancelled');
      if (t.createdBy !== actor.userId) this.ctx.access.require(scope, S.transfers, AccessLevel.UPDATE);
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.transfer, id, actor.userId, reason);
      await tx.query(`UPDATE scm_stock_transfers SET status = 'cancelled', rejection_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await auditOf(tx, scope, 'transfer', id, 'cancelled', { reason }, t.number);
    });
  }

  // --- Cycle counts / physical inventory -------------------------------------------------
  async listCounts(actor: Actor, workspaceId: string, query: z.infer<typeof docListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.requireAny(scope, [S.counts]);
      return this.listDocs(
        tx, workspaceId, query, 'scm_stock_counts c',
        `c.id, c.number, c.kind, c.blind, c.status, c.warehouse_id AS "warehouseId", w.name AS "warehouseName", c.scheduled_for::text AS "scheduledFor",
         c.started_at AS "startedAt", c.submitted_at AS "submittedAt", c.posted_at AS "postedAt", c.created_at AS "createdAt",
         (SELECT count(*)::int FROM scm_stock_count_lines x WHERE x.count_id = c.id) AS "lineCount",
         (SELECT count(*)::int FROM scm_stock_count_lines x WHERE x.count_id = c.id AND x.counted_qty IS NOT NULL) AS "countedCount"`,
        'JOIN scm_warehouses w ON w.id = c.warehouse_id', 'c',
      );
    });
  }

  async createCount(actor: Actor, workspaceId: string, input: z.infer<typeof countBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.counts, AccessLevel.UPDATE);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'count', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_stock_counts (id, organization_id, workspace_id, number, warehouse_id, location_id, category_id, kind, blind, status, scheduled_for, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, number, input.warehouseId, input.locationId ?? null, input.categoryId ?? null, input.kind, input.blind, input.scheduledFor ?? null, input.notes ?? null, actor.userId],
      );
      await auditOf(tx, scope, 'stock_count', id, 'created', input, number);
      return { id, number };
    });
  }

  /** Starting a count snapshots the system quantity of every balance in scope. */
  async startCount(actor: Actor, workspaceId: string, id: string, itemIds?: string[]) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.counts, AccessLevel.UPDATE);
      const rows = await tx.query<{ status: string; warehouseId: string; locationId: string | null; categoryId: string | null; number: string }>(
        `SELECT status, warehouse_id AS "warehouseId", location_id AS "locationId", category_id AS "categoryId", number
           FROM scm_stock_counts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Stock count', id);
      if (c.status !== 'draft') throw new ConflictError('COUNT_STATE', `This count is ${c.status.replace(/_/g, ' ')}`);
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO scm_stock_count_lines (id, count_id, item_id, location_id, batch_id, system_qty, unit_cost)
         SELECT gen_random_uuid(), $1, b.item_id, b.location_id, b.batch_id, b.on_hand, i.average_cost
           FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id AND i.deleted_at IS NULL
          WHERE b.warehouse_id = $2 AND (b.on_hand <> 0 OR b.reserved <> 0)
            AND ($3::uuid IS NULL OR b.location_id IN (
                  WITH RECURSIVE sub AS (SELECT id FROM scm_locations WHERE id = $3
                    UNION ALL SELECT l.id FROM scm_locations l JOIN sub ON l.parent_id = sub.id) SELECT id FROM sub))
            AND ($4::uuid IS NULL OR i.category_id = $4 OR i.subcategory_id = $4)
            AND ($5::uuid[] IS NULL OR b.item_id = ANY($5::uuid[]))
         RETURNING id`,
        [id, c.warehouseId, c.locationId, c.categoryId, itemIds && itemIds.length > 0 ? itemIds : null],
      );
      await tx.query(`UPDATE scm_stock_counts SET status = 'in_progress', started_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'stock_count', id, 'started', { lines: inserted.length }, c.number);
      return { id, lines: inserted.length };
    });
  }

  async getCount(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      const rows = await tx.query<Record<string, unknown> & { blind: boolean; status: string }>(
        `SELECT c.id, c.number, c.kind, c.blind, c.status, c.warehouse_id AS "warehouseId", w.name AS "warehouseName", c.location_id AS "locationId",
                c.category_id AS "categoryId", c.scheduled_for::text AS "scheduledFor", c.started_at AS "startedAt", c.submitted_at AS "submittedAt",
                c.posted_at AS "postedAt", c.adjustment_id AS "adjustmentId", c.notes
           FROM scm_stock_counts c JOIN scm_warehouses w ON w.id = c.warehouse_id WHERE c.id = $1 AND c.workspace_id = $2`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Stock count', id);
      const reveal = !c.blind || ['submitted', 'posted'].includes(c.status) || this.ctx.access.can(scope, S.counts, AccessLevel.DELETE);
      const lines = await tx.query(
        `SELECT x.id, x.item_id AS "itemId", i.sku, i.name AS "itemName", i.barcode, x.location_id AS "locationId", l.full_code AS "locationCode",
                x.batch_id AS "batchId", bt.batch_no AS "batchNo", ${reveal ? 'x.system_qty::float' : 'NULL::float'} AS "systemQty",
                x.counted_qty::float AS "countedQty", ${reveal ? '(x.counted_qty - x.system_qty)::float' : 'NULL::float'} AS variance,
                ${reveal && this.ctx.access.canSeeCost(scope) ? '((x.counted_qty - x.system_qty) * x.unit_cost)::float' : 'NULL::float'} AS "varianceValue",
                x.counted_at AS "countedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "countedByName", x.note
           FROM scm_stock_count_lines x JOIN scm_items i ON i.id = x.item_id
           LEFT JOIN scm_locations l ON l.id = x.location_id LEFT JOIN scm_batches bt ON bt.id = x.batch_id
           LEFT JOIN core_users u ON u.id = x.counted_by
          WHERE x.count_id = $1 ORDER BY l.full_code NULLS FIRST, i.name`,
        [id],
      );
      return { ...c, revealSystemQty: reveal, lines };
    });
  }

  async recordCount(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof countRecordBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.counts, AccessLevel.WRITE);
      const rows = await tx.query<{ status: string; warehouseId: string }>(
        `SELECT status, warehouse_id AS "warehouseId" FROM scm_stock_counts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Stock count', id);
      if (c.status !== 'in_progress') throw new ConflictError('COUNT_STATE', 'Counts can only be recorded while the count is in progress');
      const found = input.lines.filter((e) => !e.lineId);
      if (found.some((e) => !e.itemId)) throw new ValidationError({ itemId: 'Choose the item you found' });
      const foundItems = [...new Set(found.map((e) => e.itemId!))];
      for (const itemId of foundItems) await itemTracking(tx, workspaceId, itemId);
      const keyOf = (itemId: string, locationId?: string | null, batchId?: string | null) => `${itemId}|${locationId ?? ''}|${batchId ?? ''}`;
      const lineByKey = new Map(
        foundItems.length
          ? (await tx.query<{ id: string; itemId: string; locationId: string | null; batchId: string | null }>(
              `SELECT id, item_id AS "itemId", location_id AS "locationId", batch_id AS "batchId" FROM scm_stock_count_lines WHERE count_id = $1 AND item_id = ANY($2::uuid[])`,
              [id, foundItems],
            )).map((r) => [keyOf(r.itemId, r.locationId, r.batchId), r.id])
          : [],
      );
      // Later entries for the same line win, as they would if recorded one at a time.
      const updates = new Map<string, { qty: number; note: string | null }>();
      const inserts = new Map<string, { itemId: string; locationId: string | null; batchId: string | null; qty: number; note: string | null }>();
      for (const e of input.lines) {
        const note = e.note ?? null;
        if (e.lineId) { updates.set(e.lineId, { qty: e.countedQty, note }); continue; }
        const key = keyOf(e.itemId!, e.locationId, e.batchId);
        const lineId = lineByKey.get(key);
        if (lineId) updates.set(lineId, { qty: e.countedQty, note });
        else inserts.set(key, { itemId: e.itemId!, locationId: e.locationId ?? null, batchId: e.batchId ?? null, qty: e.countedQty, note });
      }
      if (updates.size) {
        const ids = [...updates.keys()];
        const vals = [...updates.values()];
        const updated = await tx.query<{ id: string }>(
          `UPDATE scm_stock_count_lines l SET counted_qty = u.qty, counted_by = $4, counted_at = now(), note = COALESCE(u.note, l.note)
             FROM unnest($1::uuid[], $2::numeric[], $3::text[]) AS u(id, qty, note)
            WHERE l.id = u.id AND l.count_id = $5 RETURNING l.id`,
          [ids, vals.map((v) => v.qty), vals.map((v) => v.note), actor.userId, id],
        );
        if (updated.length !== ids.length) throw new ValidationError({ lineId: 'Unknown count line' });
      }
      if (inserts.size) {
        const rows = [...inserts.values()];
        await tx.query(
          `INSERT INTO scm_stock_count_lines (id, count_id, item_id, location_id, batch_id, system_qty, counted_qty, unit_cost, counted_by, counted_at, note)
           SELECT gen_random_uuid(), $1, u.item_id, u.location_id, u.batch_id, 0, u.qty, i.average_cost, $2, now(), u.note
             FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::numeric[], $7::text[]) AS u(item_id, location_id, batch_id, qty, note)
             JOIN scm_items i ON i.id = u.item_id`,
          [id, actor.userId, rows.map((r) => r.itemId), rows.map((r) => r.locationId), rows.map((r) => r.batchId), rows.map((r) => r.qty), rows.map((r) => r.note)],
        );
      }
      return { ok: true };
    });
  }

  async submitCount(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.counts, AccessLevel.WRITE);
      const rows = await tx.query<{ status: string; number: string }>(`SELECT status, number FROM scm_stock_counts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      const c = rows[0];
      if (!c) throw new NotFoundError('Stock count', id);
      if (c.status !== 'in_progress') throw new ConflictError('COUNT_STATE', `This count is ${c.status.replace(/_/g, ' ')}`);
      const missing = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_stock_count_lines WHERE count_id = $1 AND counted_qty IS NULL`, [id]);
      if ((missing[0]?.n ?? 0) > 0) throw new ConflictError('COUNT_INCOMPLETE', `${missing[0]!.n} line(s) have not been counted yet`);
      await tx.query(`UPDATE scm_stock_counts SET status = 'submitted', submitted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      const reviewers = await holdersOf(tx, workspaceId, S.capStockPost, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, reviewers, {
        workspaceId, kind: 'supply.count.submitted', title: `Stock count ${c.number} is ready for review`, body: 'Review variances and post the count.',
        actionUrl: pageLink(scope.organizationId, workspaceId, `counts/${id}`), metadata: { countId: id }, actorId: actor.userId,
      });
      await auditOf(tx, scope, 'stock_count', id, 'submitted', {}, c.number);
      return { id, status: 'submitted' };
    });
  }

  /** Posts count variances as a `count_variance` adjustment. Requires the stock-post capability. */
  async postCount(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.capStockPost, AccessLevel.WRITE, 'Posting count variances needs the stock-post permission');
      const rows = await tx.query<{ status: string; number: string; warehouseId: string }>(
        `SELECT status, number, warehouse_id AS "warehouseId" FROM scm_stock_counts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Stock count', id);
      if (c.status !== 'submitted') throw new ConflictError('COUNT_STATE', 'Submit the count before posting it');
      const lines = await tx.query<{ id: string; itemId: string; locationId: string | null; batchId: string | null; variance: number; unitCost: number | null }>(
        `SELECT id, item_id AS "itemId", location_id AS "locationId", batch_id AS "batchId", (counted_qty - system_qty)::float AS variance, unit_cost::float AS "unitCost"
           FROM scm_stock_count_lines WHERE count_id = $1 AND counted_qty IS NOT NULL AND counted_qty <> system_qty`,
        [id],
      );
      let adjustmentId: string | null = null;
      if (lines.length > 0) {
        adjustmentId = randomUUID();
        const number = await nextNumber(tx, scope.organizationId, 'adjustment', scope.settings.prefixes);
        await tx.query(
          `INSERT INTO scm_stock_adjustments (id, organization_id, workspace_id, number, warehouse_id, reason_code, reason, status, source_type, source_id, created_by)
           VALUES ($1,$2,$3,$4,$5,'count_variance',$6,'approved','stock_count',$7,$8)`,
          [adjustmentId, scope.organizationId, workspaceId, number, c.warehouseId, `Variance from stock count ${c.number}`, id, actor.userId],
        );
        await bulkInsert(
          tx,
          'scm_stock_adjustment_lines',
          ['id', 'adjustment_id', 'item_id', 'location_id', 'batch_id', 'bucket', 'qty_delta', 'unit_cost', 'note'],
          lines.map((l) => [randomUUID(), adjustmentId, l.itemId, l.locationId, l.batchId, 'on_hand', qty(l.variance), l.unitCost, `Count ${c.number}`]),
        );
        await this.postAdjustmentTx(tx, scopePostContext(scope), adjustmentId, actor.userId);
      }
      await tx.query(`UPDATE scm_stock_counts SET status = 'posted', posted_at = now(), adjustment_id = $2, updated_at = now() WHERE id = $1`, [id, adjustmentId]);
      await auditOf(tx, scope, 'stock_count', id, 'posted', { varianceLines: lines.length, adjustmentId }, c.number);
      return { id, status: 'posted', adjustmentId, varianceLines: lines.length };
    });
  }

  async cancelCount(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.counts);
      this.ctx.access.require(scope, S.counts, AccessLevel.UPDATE);
      const rows = await tx.query<{ number: string }>(
        `UPDATE scm_stock_counts SET status = 'cancelled', updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status IN ('draft','in_progress','submitted') RETURNING number`,
        [id, workspaceId],
      );
      if (rows.length === 0) throw new ConflictError('COUNT_STATE', 'Only open counts can be cancelled');
      await auditOf(tx, scope, 'stock_count', id, 'cancelled', {}, rows[0]!.number);
    });
  }

  // --- Issues: pick → pack → issue (requisitions, consumables, departments, work orders) ----
  async listIssues(actor: Actor, workspaceId: string, query: z.infer<typeof docListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.requireAny(scope, [S.fulfillment]);
      const page = await this.listDocs(
        tx, workspaceId, query, 'scm_stock_issues s',
        `s.id, s.number, s.issue_type AS "issueType", s.status, s.warehouse_id AS "warehouseId", w.name AS "warehouseName",
         s.source_type AS "sourceType", s.source_id AS "sourceId", s.source_ref AS "sourceRef", s.recipient_employee_id AS "recipientEmployeeId",
         trim(concat_ws(' ', e.first_name, e.last_name)) AS "recipientName", s.issued_at AS "issuedAt", s.created_at AS "createdAt",
         (SELECT count(*)::int FROM scm_stock_issue_lines x WHERE x.issue_id = s.id) AS "lineCount"`,
        'JOIN scm_warehouses w ON w.id = s.warehouse_id LEFT JOIN peo_employees e ON e.id = s.recipient_employee_id', 's',
      );
      const counts = await tx.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM scm_stock_issues WHERE workspace_id = $1 GROUP BY status`,
        [workspaceId],
      );
      return { ...page, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
    });
  }

  async getIssue(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.requireAny(scope, [S.fulfillment]);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT s.id, s.number, s.issue_type AS "issueType", s.status, s.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                s.source_type AS "sourceType", s.source_id AS "sourceId", s.source_ref AS "sourceRef",
                s.recipient_employee_id AS "recipientEmployeeId", trim(concat_ws(' ', e.first_name, e.last_name)) AS "recipientName",
                s.department_id AS "departmentId", s.picked_at AS "pickedAt", s.packed_at AS "packedAt", s.issued_at AS "issuedAt", s.notes
           FROM scm_stock_issues s JOIN scm_warehouses w ON w.id = s.warehouse_id LEFT JOIN peo_employees e ON e.id = s.recipient_employee_id
          WHERE s.id = $1 AND s.workspace_id = $2`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Stock issue', id);
      const lines = await tx.query(
        `SELECT x.id, x.item_id AS "itemId", i.sku, i.name AS "itemName", i.track_serial AS "trackSerial", i.track_batch AS "trackBatch",
                x.location_id AS "locationId", l.full_code AS "locationCode", x.batch_id AS "batchId", bt.batch_no AS "batchNo",
                x.reservation_id AS "reservationId", x.serial_nos AS "serialNos", x.requested_qty::float AS "requestedQty",
                x.picked_qty::float AS "pickedQty", x.issued_qty::float AS "issuedQty"
           FROM scm_stock_issue_lines x JOIN scm_items i ON i.id = x.item_id
           LEFT JOIN scm_locations l ON l.id = x.location_id LEFT JOIN scm_batches bt ON bt.id = x.batch_id
          WHERE x.issue_id = $1 ORDER BY l.full_code NULLS FIRST, i.name`,
        [id],
      );
      return { ...rows[0], lines };
    });
  }

  async createIssueTx(
    tx: SqlExecutor,
    scopeLike: { organizationId: string; workspaceId: string; userId: string; prefixes: Record<string, string> },
    input: z.infer<typeof issueBody>,
    sourceLineIds: (string | null)[] = [],
  ): Promise<{ id: string; number: string }> {
    const id = randomUUID();
    const number = await nextNumber(tx, scopeLike.organizationId, 'issue', scopeLike.prefixes);
    await tx.query(
      `INSERT INTO scm_stock_issues (id, organization_id, workspace_id, number, warehouse_id, issue_type, source_type, source_id, source_ref,
                                     recipient_employee_id, department_id, status, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',$12,$13)`,
      [id, scopeLike.organizationId, scopeLike.workspaceId, number, input.warehouseId, input.issueType, input.sourceType ?? null, input.sourceId ?? null,
        input.sourceRef ?? null, input.recipientEmployeeId ?? null, input.departmentId ?? null, input.notes ?? null, scopeLike.userId],
    );
    await bulkInsert(
      tx,
      'scm_stock_issue_lines',
      ['id', 'issue_id', 'item_id', 'location_id', 'batch_id', 'reservation_id', 'source_line_id', 'requested_qty'],
      input.lines.map((line, index) => [randomUUID(), id, line.itemId, line.locationId ?? null, line.batchId ?? null, line.reservationId ?? null, sourceLineIds[index] ?? null, line.requestedQty]),
    );
    return { id, number };
  }

  async createIssue(actor: Actor, workspaceId: string, input: z.infer<typeof issueBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.require(scope, S.fulfillment, AccessLevel.WRITE);
      for (const itemId of new Set(input.lines.map((l) => l.itemId))) {
        const item = await itemTracking(tx, workspaceId, itemId);
        if (item.itemType === 'service') throw new ValidationError({ itemId: `${item.sku} is a service` });
      }
      const doc = await this.createIssueTx(tx, { organizationId: scope.organizationId, workspaceId, userId: actor.userId, prefixes: scope.settings.prefixes }, input);
      await auditOf(tx, scope, 'stock_issue', doc.id, 'created', { lines: input.lines.length }, doc.number);
      return doc;
    });
  }

  async pickIssue(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof pickBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.require(scope, S.fulfillment, AccessLevel.WRITE);
      const doc = await this.lockIssue(tx, workspaceId, id, ['draft', 'picking']);
      const lineRows = await tx.query<{ id: string; requestedQty: number; reservationId: string | null; itemId: string }>(
        `SELECT id, requested_qty::float AS "requestedQty", reservation_id AS "reservationId", item_id AS "itemId"
           FROM scm_stock_issue_lines WHERE issue_id = $1 AND id = ANY($2::uuid[])`,
        [id, input.lines.map((e) => e.lineId)],
      );
      const issueLines = new Map(lineRows.map((l) => [l.id, l]));
      const reservationIds = [...new Set(lineRows.flatMap((l) => (l.reservationId ? [l.reservationId] : [])))];
      const reservations = new Map(
        reservationIds.length
          ? (await tx.query<{ id: string; locationId: string | null; batchId: string | null }>(
              `SELECT id, location_id AS "locationId", batch_id AS "batchId" FROM scm_reservations WHERE id = ANY($1::uuid[])`,
              [reservationIds],
            )).map((r) => [r.id, r])
          : [],
      );
      const tracking = new Map<string, Awaited<ReturnType<typeof itemTracking>>>();
      for (const entry of input.lines) {
        const line = issueLines.get(entry.lineId);
        if (!line) throw new ValidationError({ lineId: 'Unknown issue line' });
        if (entry.pickedQty > line.requestedQty) throw new ValidationError({ pickedQty: 'Cannot pick more than requested' });
        if (line.reservationId && (entry.locationId !== undefined || entry.batchId !== undefined)) {
          const r = reservations.get(line.reservationId);
          if ((entry.locationId ?? null) !== (r?.locationId ?? null) || (entry.batchId ?? null) !== (r?.batchId ?? null)) {
            throw new ValidationError({ locationId: 'Reserved stock must be picked from its reserved bin and batch' });
          }
        }
        if (entry.serialNos?.length) {
          let item = tracking.get(line.itemId);
          if (!item) {
            item = await itemTracking(tx, workspaceId, line.itemId);
            tracking.set(line.itemId, item);
          }
          if (item.trackSerial && entry.serialNos.length !== entry.pickedQty) throw new ValidationError({ serialNos: `Scan ${entry.pickedQty} serial number(s)` });
        }
        await tx.query(
          `UPDATE scm_stock_issue_lines SET picked_qty = $2, location_id = COALESCE($3, location_id), batch_id = COALESCE($4, batch_id), serial_nos = COALESCE($5, serial_nos)
            WHERE id = $1`,
          [entry.lineId, entry.pickedQty, entry.locationId ?? null, entry.batchId ?? null, entry.serialNos ?? null],
        );
      }
      await tx.query(`UPDATE scm_stock_issues SET status = 'picking', picked_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'stock_issue', id, 'picked', { lines: input.lines.length }, doc.number);
      return { id, status: 'picking' };
    });
  }

  async packIssue(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.require(scope, S.fulfillment, AccessLevel.WRITE);
      const doc = await this.lockIssue(tx, workspaceId, id, ['picking']);
      const unpicked = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_stock_issue_lines WHERE issue_id = $1 AND picked_qty = 0`, [id]);
      const total = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_stock_issue_lines WHERE issue_id = $1`, [id]);
      if ((unpicked[0]?.n ?? 0) === (total[0]?.n ?? 0)) throw new ConflictError('ISSUE_NOT_PICKED', 'Pick at least one line before packing');
      await tx.query(`UPDATE scm_stock_issues SET status = 'packed', packed_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'stock_issue', id, 'packed', {}, doc.number);
      return { id, status: 'packed' };
    });
  }

  /** Posts picked quantities out of stock, consuming reservations and updating the source requisition. */
  async completeIssue(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.require(scope, S.fulfillment, AccessLevel.WRITE);
      return this.completeIssueTx(tx, scopePostContext(scope), id, actor.userId);
    });
  }

  async completeIssueTx(tx: SqlExecutor, ctx: PostContext, id: string, actorId: string) {
    const doc = await this.lockIssue(tx, ctx.workspaceId, id, ['draft', 'picking', 'packed']);
    const lines = await tx.query<{ id: string; itemId: string; locationId: string | null; batchId: string | null; reservationId: string | null; sourceLineId: string | null; picked: number; requested: number; serialNos: string[] | null }>(
      `SELECT id, item_id AS "itemId", location_id AS "locationId", batch_id AS "batchId", reservation_id AS "reservationId",
              source_line_id AS "sourceLineId", picked_qty::float AS picked, requested_qty::float AS requested, serial_nos AS "serialNos"
         FROM scm_stock_issue_lines WHERE issue_id = $1 FOR UPDATE`,
      [id],
    );
    const correlationId = randomUUID();
    let issuedAny = false;
    for (const line of lines) {
      const quantityOut = doc.status === 'draft' ? line.requested : line.picked;
      if (quantityOut <= 0) continue;
      const item = await itemTracking(tx, ctx.workspaceId, line.itemId);
      assertTracking(item, quantityOut, line.batchId, line.serialNos);
      const movements: Movement[] = [];
      let fromReservation = 0;
      if (line.reservationId) {
        const r = await tx.query<{ open: number; locationId: string | null; batchId: string | null; number: string }>(
          `SELECT (quantity - fulfilled_qty - released_qty)::float AS open, location_id AS "locationId", batch_id AS "batchId", number
             FROM scm_reservations WHERE id = $1 AND status IN ('active','partially_fulfilled') FOR UPDATE`,
          [line.reservationId],
        );
        if (r[0]) {
          fromReservation = Math.min(r[0].open, quantityOut);
          if (fromReservation > 0) {
            movements.push({ itemId: line.itemId, warehouseId: doc.warehouseId, locationId: r[0].locationId, batchId: r[0].batchId, bucket: 'reserved',
              quantity: -fromReservation, movementType: 'issue', reasonCode: 'issue', reason: `Reservation consumed by ${doc.number}`,
              sourceType: 'issue', sourceId: id, sourceLineId: line.id, sourceRef: doc.number });
          }
          const nowFulfilled = r[0].open - fromReservation <= 0;
          await tx.query(`UPDATE scm_reservations SET fulfilled_qty = fulfilled_qty + $2, status = $3, updated_at = now() WHERE id = $1`,
            [line.reservationId, fromReservation, nowFulfilled ? 'fulfilled' : 'partially_fulfilled']);
        }
      }
      movements.push({ itemId: line.itemId, warehouseId: doc.warehouseId, locationId: line.locationId, batchId: line.batchId, bucket: 'on_hand',
        quantity: -quantityOut, movementType: doc.issueType === 'maintenance' ? 'maintenance_issue' : item.itemType === 'consumable' ? 'consumption' : 'issue',
        reasonCode: item.itemType === 'consumable' ? 'consumption' : 'issue', reason: `Issued on ${doc.number}${doc.sourceRef ? ` for ${doc.sourceRef}` : ''}`,
        sourceType: 'issue', sourceId: id, sourceLineId: line.id, sourceRef: doc.number, serialNos: line.serialNos });
      const posted = await this.ctx.ledger.post(tx, { ...ctx, correlationId }, movements);
      const unitCost = posted.find((p) => p.bucket === 'on_hand')?.unitCost ?? 0;
      if (line.serialNos?.length) await upsertSerials(tx, ctx.workspaceId, line.itemId, line.serialNos, { status: 'issued', warehouseId: null, sourceRef: doc.number, expect: ['in_stock', 'reserved'] });
      await tx.query(`UPDATE scm_stock_issue_lines SET issued_qty = $2, unit_cost = $3 WHERE id = $1`, [line.id, quantityOut, unitCost]);
      if (line.sourceLineId) {
        await tx.query(
          `UPDATE scm_requisition_lines SET issued_qty = issued_qty + $2, reserved_qty = greatest(reserved_qty - $3, 0),
                  status = CASE WHEN issued_qty + $2 >= quantity THEN 'fulfilled' ELSE status END
            WHERE id = $1`,
          [line.sourceLineId, quantityOut, fromReservation],
        );
      }
      issuedAny = true;
    }
    if (!issuedAny) throw new ConflictError('ISSUE_EMPTY', 'Nothing has been picked to issue');
    await tx.query(`UPDATE scm_stock_issues SET status = 'issued', issued_at = now(), issued_by = $2, updated_at = now() WHERE id = $1`, [id, actorId]);
    if (doc.sourceType === 'requisition' && doc.sourceId) await refreshRequisitionStatus(tx, doc.sourceId);
    if (doc.recipientEmployeeId) {
      const userRows = await tx.query<{ userId: string | null }>(`SELECT user_id AS "userId" FROM peo_employees WHERE id = $1`, [doc.recipientEmployeeId]);
      const userId = userRows[0]?.userId;
      if (userId) {
        await this.ctx.notifier.notify(tx, {
          userId, workspaceId: ctx.workspaceId, kind: 'supply.issue.completed', title: `Items issued to you (${doc.number})`,
          body: doc.sourceRef ? `For ${doc.sourceRef}` : 'Collect them from the store.', actionUrl: `/org/${ctx.organizationId}/w/${ctx.workspaceId}/people/resources`,
          metadata: { issueId: id }, actorId,
        });
      }
    }
    await audit(tx, { organizationId: ctx.organizationId, workspaceId: ctx.workspaceId, actor: ctx.actor, entity: 'stock_issue', entityId: id, entityRef: doc.number, action: 'issued' });
    return { id, status: 'issued' };
  }

  async cancelIssue(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.fulfillment);
      this.ctx.access.require(scope, S.fulfillment, AccessLevel.UPDATE);
      const doc = await this.lockIssue(tx, workspaceId, id, ['draft', 'picking', 'packed']);
      await tx.query(`UPDATE scm_stock_issues SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'stock_issue', id, 'cancelled', {}, doc.number);
    });
  }

  private async lockIssue(tx: SqlExecutor, workspaceId: string, id: string, allowed: string[]) {
    const rows = await tx.query<{ number: string; status: string; warehouseId: string; issueType: string; sourceType: string | null; sourceId: string | null; sourceRef: string | null; recipientEmployeeId: string | null }>(
      `SELECT number, status, warehouse_id AS "warehouseId", issue_type AS "issueType", source_type AS "sourceType", source_id AS "sourceId",
              source_ref AS "sourceRef", recipient_employee_id AS "recipientEmployeeId"
         FROM scm_stock_issues WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const doc = rows[0];
    if (!doc) throw new NotFoundError('Stock issue', id);
    if (!allowed.includes(doc.status)) throw new ConflictError('ISSUE_STATE', `This issue is ${doc.status}`);
    return doc;
  }

  // --- Reorder planning -------------------------------------------------------------------
  async reorderScan(workspaceId: string): Promise<{ created: number; itemIds: string[] }> {
    return this.ctx.sql.run(async (tx) => {
      const low = await tx.query<{ itemId: string; warehouseId: string | null; available: number; reorderLevel: number; suggested: number; sku: string; name: string }>(
        `SELECT i.id AS "itemId", i.default_warehouse_id AS "warehouseId",
                coalesce(sum(b.on_hand - b.reserved), 0)::float AS available, greatest(i.reorder_level, i.min_stock)::float AS "reorderLevel",
                greatest(coalesce(nullif(i.reorder_qty, 0), coalesce(i.max_stock, greatest(i.reorder_level, i.min_stock) * 2) - coalesce(sum(b.on_hand - b.reserved), 0)), 1)::float AS suggested,
                i.sku, i.name
           FROM scm_items i LEFT JOIN scm_stock_balances b ON b.item_id = i.id
          WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type IN ('stock','consumable')
            AND (i.reorder_level > 0 OR i.min_stock > 0)
          GROUP BY i.id
         HAVING coalesce(sum(b.on_hand - b.reserved), 0)
                + coalesce((SELECT sum(l.quantity * coalesce(l.conversion_factor, 1) - l.received_qty * coalesce(l.conversion_factor, 1))
                              FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id
                             WHERE l.item_id = i.id AND po.status IN ('approved','sent','confirmed','partially_received') AND po.drop_ship_order_id IS NULL), 0)
                <= greatest(i.reorder_level, i.min_stock)`,
        [workspaceId],
      );
      // One statement for all candidates; open suggestions are never duplicated.
      const inserted = low.length
        ? await tx.query<{ itemId: string }>(
            `INSERT INTO scm_reorder_suggestions (id, workspace_id, item_id, warehouse_id, available_qty, reorder_level, suggested_qty, reason)
             SELECT gen_random_uuid(), $1, c.item_id, c.warehouse_id, c.available, c.reorder_level, c.suggested, c.reason
               FROM unnest($2::uuid[], $3::uuid[], $4::numeric[], $5::numeric[], $6::numeric[], $7::text[])
                    AS c(item_id, warehouse_id, available, reorder_level, suggested, reason)
              WHERE NOT EXISTS (SELECT 1 FROM scm_reorder_suggestions s WHERE s.item_id = c.item_id AND s.status = 'open'
                                  AND COALESCE(s.warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(c.warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid))
             RETURNING item_id AS "itemId"`,
            [workspaceId, low.map((r) => r.itemId), low.map((r) => r.warehouseId), low.map((r) => r.available), low.map((r) => r.reorderLevel),
              low.map((r) => qty(r.suggested)), low.map((r) => `Available ${r.available} is at or below reorder level ${r.reorderLevel}`)],
          )
        : [];
      const createdSet = new Set(inserted.map((r) => r.itemId));
      const created = low.filter((l) => createdSet.has(l.itemId)).map((l) => l.itemId);
      if (created.length > 0) {
        const recipients = await holdersOf(tx, workspaceId, S.items, AccessLevel.UPDATE);
        const org = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
        await this.ctx.notifier.notifyMany(tx, recipients, {
          workspaceId, kind: 'supply.stock.low', title: `${created.length} item(s) reached their reorder level`,
          body: low.filter((l) => createdSet.has(l.itemId)).slice(0, 5).map((l) => `${l.sku} (${l.available} left)`).join(', '),
          actionUrl: pageLink(org[0]!.organizationId, workspaceId, 'stock?tab=reorder'), metadata: { itemIds: created },
        });
        this.ctx.emit(workspaceId, 'scm.stock.low', { itemIds: created, count: created.length });
      }
      return { created: created.length, itemIds: created };
    });
  }

  async reorderSuggestions(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      this.ctx.access.requireAny(scope, [S.stock]);
      const items = await tx.query(
        `SELECT s.id, s.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, s.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                s.available_qty::float AS "availableQty", s.reorder_level::float AS "reorderLevel", s.suggested_qty::float AS "suggestedQty",
                s.reason, s.status, s.requisition_id AS "requisitionId", s.created_at AS "createdAt",
                i.preferred_vendor_id AS "preferredVendorId", v.name AS "preferredVendorName", i.lead_time_days AS "leadTimeDays"
           FROM scm_reorder_suggestions s JOIN scm_items i ON i.id = s.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
           LEFT JOIN scm_warehouses w ON w.id = s.warehouse_id LEFT JOIN scm_vendors v ON v.id = i.preferred_vendor_id
          WHERE s.workspace_id = $1 AND s.status = 'open' ORDER BY i.is_critical DESC, s.created_at`,
        [workspaceId],
      );
      return { items };
    });
  }

  async dismissSuggestion(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stock);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE scm_reorder_suggestions SET status = 'dismissed', resolved_by = $3, resolved_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'open' RETURNING id`,
        [id, workspaceId, actor.userId],
      );
      if (rows.length === 0) throw new NotFoundError('Reorder suggestion', id);
      await auditOf(tx, scope, 'reorder_suggestion', id, 'dismissed');
    });
  }
}

/** Rolls requisition status forward from its lines (fulfilled / partially fulfilled / ordered). */
export async function refreshRequisitionStatus(tx: SqlExecutor, requisitionId: string): Promise<void> {
  const rows = await tx.query<{ status: string; lines: number; fulfilled: number; ordered: number; partial: number }>(
    `SELECT r.status,
            count(l.id)::int AS lines,
            count(l.id) FILTER (WHERE l.status IN ('fulfilled','cancelled') OR l.issued_qty + l.received_qty >= l.quantity)::int AS fulfilled,
            count(l.id) FILTER (WHERE l.ordered_qty + l.issued_qty + l.reserved_qty >= l.quantity)::int AS ordered,
            count(l.id) FILTER (WHERE l.issued_qty + l.received_qty > 0 OR l.ordered_qty > 0)::int AS partial
       FROM scm_requisitions r LEFT JOIN scm_requisition_lines l ON l.requisition_id = r.id
      WHERE r.id = $1 GROUP BY r.id`,
    [requisitionId],
  );
  const r = rows[0];
  if (!r || ['draft', 'pending_approval', 'rejected', 'returned', 'cancelled', 'closed'].includes(r.status)) return;
  let next = r.status;
  if (r.lines > 0 && r.fulfilled === r.lines) next = 'fulfilled';
  else if (r.partial > 0 && r.fulfilled > 0) next = 'partially_fulfilled';
  else if (r.lines > 0 && r.ordered === r.lines) next = 'ordered';
  else if (r.partial > 0) next = 'partially_ordered';
  if (next !== r.status) {
    await tx.query(`UPDATE scm_requisitions SET status = $2, closed_at = CASE WHEN $2 = 'fulfilled' THEN now() ELSE closed_at END, updated_at = now() WHERE id = $1`, [requisitionId, next]);
  }
}
