import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalOutcome, ApprovalRequestRow } from '../../approvals/engine.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { addDaysIso, APPROVAL_TYPES, audit, json, money, nextNumber, pageFrom, paged, Params, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { upsertSerials } from '../ledger.js';
import { itemTracking, scopePostContext } from './stock.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const OPEN = ['requested', 'pending_approval', 'approved', 'scheduled', 'in_progress', 'on_hold'];

export const planBody = z.object({
  assetId: uuid,
  name: z.string().trim().min(2).max(200),
  intervalDays: z.number().int().min(1).max(3650),
  nextDueOn: isoDate,
  vendorId: optUuid,
  checklist: z.array(z.object({ label: z.string().trim().min(1).max(200) })).max(100).default([]),
  isActive: z.boolean().default(true),
  meterId: optUuid,
  meterInterval: z.coerce.number().positive().nullable().optional(),
});

export const meterBody = z.object({
  assetId: uuid,
  name: z.string().trim().min(2).max(120),
  unit: z.string().trim().min(1).max(40).default('units'),
  warnAt: z.coerce.number().nullable().optional(),
  criticalAt: z.coerce.number().nullable().optional(),
  isActive: z.boolean().default(true),
});

export const meterReadingBody = z.object({
  value: z.coerce.number(),
  note: optText(400),
});

export const orderBody = z.object({
  assetId: uuid,
  planId: optUuid,
  kind: z.enum(['preventive', 'corrective', 'scheduled', 'emergency', 'warranty', 'upgrade']).default('corrective'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  title: z.string().trim().min(3).max(200),
  description: optText(5000),
  providerType: z.enum(['internal', 'vendor']).default('internal'),
  vendorId: optUuid,
  technicianEmployeeId: optUuid,
  estimateAmount: z.coerce.number().min(0).default(0),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  scheduledFor: isoDate.nullable().optional(),
  dueBy: isoDate.nullable().optional(),
  warrantyClaim: z.boolean().default(false),
  warrantyClaimRef: optText(120),
});

export const partBody = z.object({
  itemId: uuid,
  warehouseId: uuid,
  locationId: optUuid,
  batchId: optUuid,
  quantity: z.coerce.number().positive(),
  serialNos: z.array(z.string().trim().min(1).max(120)).max(1000).optional(),
});

export const completeOrderBody = z.object({
  resolution: z.string().trim().min(3).max(5000),
  labourCost: z.coerce.number().min(0).default(0),
  downtimeMinutes: z.number().int().min(0).max(1_000_000).nullable().optional(),
  assetCondition: z.enum(['new', 'good', 'fair', 'poor', 'damaged', 'unusable']).optional(),
  warrantyClaimStatus: z.enum(['filed', 'accepted', 'rejected', 'settled']).nullable().optional(),
});

export class MaintenanceService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, S.maintenance);
  }

  private async event(tx: SqlExecutor, workspaceId: string, assetId: string, event: string, actorId: string | null, summary: string, data: Record<string, unknown> = {}) {
    await tx.query(`INSERT INTO scm_asset_events (id, workspace_id, asset_id, event, actor_id, summary, data) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), workspaceId, assetId, event, actorId, summary, json(data)]);
  }

  // --- Plans ---------------------------------------------------------------------------
  async plans(actor: Actor, workspaceId: string, assetId?: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.maintenance]);
      return tx.query(
        `SELECT p.id, p.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName", p.name, p.interval_days AS "intervalDays",
                p.next_due_on::text AS "nextDueOn", p.last_done_on::text AS "lastDoneOn", p.vendor_id AS "vendorId", v.name AS "vendorName", p.checklist, p.is_active AS "isActive",
                p.meter_id AS "meterId", p.meter_interval::float AS "meterInterval", p.last_done_reading::float AS "lastDoneReading",
                m.name AS "meterName", m.current_value::float AS "meterValue",
                (p.next_due_on < CURRENT_DATE OR (p.meter_id IS NOT NULL AND p.meter_interval IS NOT NULL AND m.current_value - coalesce(p.last_done_reading, 0) >= p.meter_interval)) AS overdue
           FROM scm_maintenance_plans p JOIN peo_assets a ON a.id = p.asset_id LEFT JOIN scm_vendors v ON v.id = p.vendor_id
           LEFT JOIN scm_asset_meters m ON m.id = p.meter_id
          WHERE p.workspace_id = $1 AND ($2::uuid IS NULL OR p.asset_id = $2) ORDER BY p.is_active DESC, p.next_due_on`,
        [workspaceId, assetId ?? null],
      );
    });
  }

  async savePlan(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof planBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const asset = await tx.query<{ status: string }>(`SELECT status FROM peo_assets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.assetId, workspaceId]);
      if (!asset[0]) throw new ValidationError({ assetId: 'Unknown asset' });
      if (asset[0].status === 'disposed') throw new ConflictError('ASSET_DISPOSED', 'Disposed assets cannot be maintained');
      if (id) {
        const rows = await tx.query(
          `UPDATE scm_maintenance_plans SET asset_id = $3, name = $4, interval_days = $5, next_due_on = $6, vendor_id = $7, checklist = $8, is_active = $9,
                  meter_id = $10, meter_interval = $11, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 RETURNING id`,
          [id, workspaceId, input.assetId, input.name, input.intervalDays, input.nextDueOn, input.vendorId ?? null, json(input.checklist), input.isActive, input.meterId ?? null, input.meterInterval ?? null],
        );
        if (rows.length === 0) throw new NotFoundError('Maintenance plan', id);
      } else {
        id = randomUUID();
        await tx.query(
          `INSERT INTO scm_maintenance_plans (id, workspace_id, asset_id, name, interval_days, next_due_on, vendor_id, checklist, is_active, created_by, meter_id, meter_interval)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, workspaceId, input.assetId, input.name, input.intervalDays, input.nextDueOn, input.vendorId ?? null, json(input.checklist), input.isActive, actor.userId, input.meterId ?? null, input.meterInterval ?? null],
        );
      }
      await auditOf(tx, scope, 'maintenance_plan', id, 'saved', input, input.name);
      return { id };
    });
  }

  // --- Work orders ------------------------------------------------------------------------
  async list(actor: Actor, workspaceId: string, query: { status?: string; assetId?: string; open?: boolean; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.maintenance]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1'];
      if (query.status) where.push(`o.status = ${p.add(query.status)}`);
      if (query.assetId) where.push(`o.asset_id = ${p.add(query.assetId)}`);
      if (query.open) where.push(`o.status = ANY(${p.add(OPEN)}::text[])`);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT o.id, o.number, o.kind, o.priority, o.status, o.title, o.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName",
                o.provider_type AS "providerType", v.name AS "vendorName", o.scheduled_for::text AS "scheduledFor", o.due_by::text AS "dueBy",
                ${cost ? '(o.labour_cost + o.parts_cost)::float' : 'NULL::float'} AS "totalCost", o.created_at AS "createdAt", o.completed_at AS "completedAt",
                (o.due_by < CURRENT_DATE AND o.status = ANY(${p.add(OPEN)}::text[])) AS overdue, count(*) OVER()::int AS "totalCount"
           FROM scm_maintenance_orders o JOIN peo_assets a ON a.id = o.asset_id LEFT JOIN scm_vendors v ON v.id = o.vendor_id
          WHERE ${where.join(' AND ')} ORDER BY CASE o.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, o.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<{ open: number; overdue: number; warranty: number; inProgress: number; waiting: number; ready: number; doing: number; done: number }>(
        `SELECT count(*) FILTER (WHERE status = ANY($2::text[]))::int AS open,
                count(*) FILTER (WHERE status = ANY($2::text[]) AND due_by < CURRENT_DATE)::int AS overdue,
                count(*) FILTER (WHERE status = ANY($2::text[]) AND kind = 'warranty')::int AS warranty,
                count(*) FILTER (WHERE status = 'in_progress')::int AS "inProgress",
                count(*) FILTER (WHERE status IN ('requested','pending_approval'))::int AS waiting,
                count(*) FILTER (WHERE status IN ('approved','scheduled'))::int AS ready,
                count(*) FILTER (WHERE status IN ('in_progress','on_hold'))::int AS doing,
                count(*) FILTER (WHERE status = 'completed')::int AS done
           FROM scm_maintenance_orders WHERE workspace_id = $1`,
        [workspaceId, OPEN],
      );
      return {
        ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page),
        summary: summary ?? { open: 0, overdue: 0, warranty: 0, inProgress: 0, waiting: 0, ready: 0, doing: 0, done: 0 },
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.maintenance]);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT o.id, o.number, o.kind, o.priority, o.status, o.title, o.description, o.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName",
                a.warranty_end::text AS "warrantyEnd", o.plan_id AS "planId", o.incident_id AS "incidentId", o.provider_type AS "providerType",
                o.vendor_id AS "vendorId", v.name AS "vendorName", o.technician_employee_id AS "technicianEmployeeId",
                trim(concat_ws(' ', e.first_name, e.last_name)) AS "technicianName", ${cost ? 'o.estimate_amount::float' : 'NULL::float'} AS "estimateAmount",
                ${cost ? 'o.labour_cost::float' : 'NULL::float'} AS "labourCost", ${cost ? 'o.parts_cost::float' : 'NULL::float'} AS "partsCost", o.currency,
                o.scheduled_for::text AS "scheduledFor", o.due_by::text AS "dueBy", o.started_at AS "startedAt", o.completed_at AS "completedAt",
                o.downtime_minutes AS "downtimeMinutes", o.warranty_claim AS "warrantyClaim", o.warranty_claim_ref AS "warrantyClaimRef",
                o.warranty_claim_status AS "warrantyClaimStatus", o.resolution, o.approval_request_id AS "approvalRequestId", o.created_at AS "createdAt"
           FROM scm_maintenance_orders o JOIN peo_assets a ON a.id = o.asset_id LEFT JOIN scm_vendors v ON v.id = o.vendor_id
           LEFT JOIN peo_employees e ON e.id = o.technician_employee_id
          WHERE o.id = $1 AND o.workspace_id = $2`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Maintenance order', id);
      const parts = await tx.query(
        `SELECT p.id, p.item_id AS "itemId", i.sku, i.name AS "itemName", p.warehouse_id AS "warehouseId", w.name AS "warehouseName", p.quantity::float AS quantity,
                ${cost ? 'p.unit_cost::float' : 'NULL::float'} AS "unitCost", p.issued_at AS "issuedAt"
           FROM scm_maintenance_parts p JOIN scm_items i ON i.id = p.item_id JOIN scm_warehouses w ON w.id = p.warehouse_id WHERE p.order_id = $1 ORDER BY p.issued_at`,
        [id],
      );
      return { ...rows[0], parts };
    });
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof orderBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      return this.createTx(tx, scope, input, null);
    });
  }

  async createTx(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof orderBody>, incidentId: string | null) {
    const asset = await tx.query<{ status: string; assetTag: string; warrantyEnd: string | null }>(
      `SELECT status, asset_tag AS "assetTag", warranty_end::text AS "warrantyEnd" FROM peo_assets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [input.assetId, scope.workspaceId],
    );
    const a = asset[0];
    if (!a) throw new ValidationError({ assetId: 'Unknown asset' });
    if (['disposed', 'lost'].includes(a.status)) throw new ConflictError('ASSET_STATE', `${a.assetTag} is ${a.status}`);
    if (input.providerType === 'vendor' && !input.vendorId) throw new ValidationError({ vendorId: 'Choose the service vendor' });
    if (input.warrantyClaim && a.warrantyEnd && a.warrantyEnd < todayIso()) throw new ConflictError('WARRANTY_EXPIRED', `${a.assetTag}'s warranty ended on ${a.warrantyEnd}`);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'maintenance', scope.settings.prefixes);
    await tx.query(
      `INSERT INTO scm_maintenance_orders (id, organization_id, workspace_id, number, asset_id, plan_id, incident_id, kind, priority, status, title, description,
                                           provider_type, vendor_id, technician_employee_id, estimate_amount, labour_cost, parts_cost, currency, scheduled_for, due_by,
                                           warranty_claim, warranty_claim_ref, warranty_claim_status, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending_approval',$10,$11,$12,$13,$14,$15,0,0,$16,$17,$18,$19,$20,$21,$22)`,
      [id, scope.organizationId, scope.workspaceId, number, input.assetId, input.planId ?? null, incidentId, input.kind, input.priority, input.title,
        input.description ?? null, input.providerType, input.vendorId ?? null, input.technicianEmployeeId ?? null, input.estimateAmount,
        input.currency ?? scope.settings.baseCurrency, input.scheduledFor ?? null, input.dueBy ?? null, input.warrantyClaim, input.warrantyClaimRef ?? null,
        input.warrantyClaim ? 'filed' : null, scope.userId],
    );
    await this.event(tx, scope.workspaceId, input.assetId, 'maintenance_requested', scope.userId, `${number}: ${input.title}`, { orderId: id });
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.maintenance, entityId: id, entityRef: number,
      title: `${number}: ${input.title} (${a.assetTag})`, amount: input.estimateAmount, currency: input.currency ?? scope.settings.baseCurrency,
      context: { kind: input.kind, priority: input.priority, providerType: input.providerType, warrantyClaim: input.warrantyClaim },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `maintenance/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_maintenance_orders SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'maintenance_order', id, 'created', input, number);
    return { id, number };
  }

  readonly fromIncident = async (tx: SqlExecutor, scope: SupplyScope, incidentId: string) => {
    const rows = await tx.query<{ assetId: string; kind: string; description: string; number: string }>(
      `SELECT asset_id AS "assetId", kind, description, number FROM scm_asset_incidents WHERE id = $1 AND workspace_id = $2`,
      [incidentId, scope.workspaceId],
    );
    const inc = rows[0];
    if (!inc) throw new NotFoundError('Incident', incidentId);
    return this.createTx(tx, scope, {
      assetId: inc.assetId, kind: 'corrective', priority: inc.kind === 'malfunction' ? 'high' : 'normal', title: `Repair after ${inc.number}`,
      description: inc.description, providerType: 'internal', estimateAmount: 0, warrantyClaim: false,
    }, incidentId);
  };

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<{ status: string; scheduledFor: string | null; number: string; requestedBy: string; assetId: string }>(
      `SELECT status, scheduled_for::text AS "scheduledFor", number, requested_by AS "requestedBy", asset_id AS "assetId" FROM scm_maintenance_orders WHERE id = $1 FOR UPDATE`,
      [request.entityId],
    );
    const o = rows[0];
    if (!o || o.status !== 'pending_approval') return;
    const status = outcome === 'approved' ? (o.scheduledFor ? 'scheduled' : 'approved') : outcome === 'returned' ? 'requested' : outcome === 'cancelled' ? 'cancelled' : 'rejected';
    await tx.query(`UPDATE scm_maintenance_orders SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1`, [request.entityId, status, request.id]);
    await audit(tx, { organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId }, entity: 'maintenance_order', entityId: request.entityId, entityRef: o.number, action: outcome, data: { comment } });
  };

  private async lock(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ status: string; number: string; assetId: string; planId: string | null; assetStatusBefore: string | null; incidentId: string | null }>(
      `SELECT status, number, asset_id AS "assetId", plan_id AS "planId", asset_status_before AS "assetStatusBefore", incident_id AS "incidentId"
         FROM scm_maintenance_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Maintenance order', id);
    return rows[0];
  }

  async start(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const o = await this.lock(tx, workspaceId, id);
      if (!['approved', 'scheduled', 'on_hold'].includes(o.status)) throw new ConflictError('MAINTENANCE_STATE', `${o.number} is ${o.status.replace(/_/g, ' ')}`);
      const asset = await tx.query<{ status: string }>(`SELECT status FROM peo_assets WHERE id = $1 FOR UPDATE`, [o.assetId]);
      const before = o.assetStatusBefore ?? asset[0]?.status ?? 'available';
      await tx.query(`UPDATE scm_maintenance_orders SET status = 'in_progress', started_at = coalesce(started_at, now()), asset_status_before = $2, updated_at = now() WHERE id = $1`, [id, before]);
      if (['available', 'damaged', 'reserved'].includes(asset[0]?.status ?? '')) await tx.query(`UPDATE peo_assets SET status = 'repair', updated_at = now() WHERE id = $1`, [o.assetId]);
      await this.event(tx, workspaceId, o.assetId, 'maintenance_started', actor.userId, o.number, { orderId: id });
      await auditOf(tx, scope, 'maintenance_order', id, 'started', {}, o.number);
    });
  }

  async hold(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const o = await this.lock(tx, workspaceId, id);
      if (o.status !== 'in_progress') throw new ConflictError('MAINTENANCE_STATE', 'Only work in progress can be put on hold');
      await tx.query(`UPDATE scm_maintenance_orders SET status = 'on_hold', resolution = concat_ws(E'\\n', resolution, $2::text), updated_at = now() WHERE id = $1`, [id, `On hold: ${reason}`]);
      await auditOf(tx, scope, 'maintenance_order', id, 'on_hold', { reason }, o.number);
    });
  }

  /** Spare parts leave stock through the ledger and are costed onto the work order. */
  async issuePart(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof partBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const o = await this.lock(tx, workspaceId, id);
      if (!['approved', 'scheduled', 'in_progress', 'on_hold'].includes(o.status)) throw new ConflictError('MAINTENANCE_STATE', `${o.number} is ${o.status}`);
      const item = await itemTracking(tx, workspaceId, input.itemId);
      if (item.trackSerial && (input.serialNos?.length ?? 0) !== input.quantity) throw new ValidationError({ serialNos: `${item.sku} is serial-tracked; scan ${input.quantity} serial number(s)` });
      if (item.trackBatch && !input.batchId) throw new ValidationError({ batchId: `${item.sku} is batch-tracked; choose the batch` });
      const posted = await this.ctx.ledger.post(tx, scopePostContext(scope, id), [{
        itemId: input.itemId, warehouseId: input.warehouseId, locationId: input.locationId ?? null, batchId: input.batchId ?? null, bucket: 'on_hand',
        quantity: -input.quantity, movementType: 'maintenance_issue', reasonCode: 'maintenance', reason: `Spare parts for ${o.number}`, sourceType: 'maintenance',
        sourceId: id, sourceRef: o.number, serialNos: input.serialNos ?? null,
      }]);
      if (input.serialNos?.length) await upsertSerials(tx, workspaceId, input.itemId, input.serialNos, { status: 'issued', warehouseId: null, sourceRef: o.number, expect: ['in_stock'] });
      const total = money(Math.abs(posted[0]?.totalValue ?? 0));
      const unit = money(total / input.quantity);
      await tx.query(
        `INSERT INTO scm_maintenance_parts (id, order_id, item_id, warehouse_id, location_id, quantity, unit_cost, issued_at, issued_by) VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8)`,
        [randomUUID(), id, input.itemId, input.warehouseId, input.locationId ?? null, input.quantity, unit, actor.userId],
      );
      await tx.query(`UPDATE scm_maintenance_orders SET parts_cost = parts_cost + $2, updated_at = now() WHERE id = $1`, [id, total]);
      await auditOf(tx, scope, 'maintenance_order', id, 'part_issued', { ...input, total }, o.number);
      return { cost: total };
    });
  }

  async complete(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof completeOrderBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const o = await this.lock(tx, workspaceId, id);
      if (!['in_progress', 'on_hold', 'approved', 'scheduled'].includes(o.status)) throw new ConflictError('MAINTENANCE_STATE', `${o.number} is ${o.status}`);
      await tx.query(
        `UPDATE scm_maintenance_orders SET status = 'completed', completed_at = now(), started_at = coalesce(started_at, now()), resolution = $2, labour_cost = $3,
                downtime_minutes = coalesce($4, CASE WHEN started_at IS NOT NULL THEN (extract(epoch FROM now() - started_at) / 60)::int END),
                warranty_claim_status = coalesce($5, warranty_claim_status), updated_at = now() WHERE id = $1`,
        [id, input.resolution, input.labourCost, input.downtimeMinutes ?? null, input.warrantyClaimStatus ?? null],
      );
      const asset = await tx.query<{ status: string }>(`SELECT status FROM peo_assets WHERE id = $1 FOR UPDATE`, [o.assetId]);
      if (asset[0]?.status === 'repair') {
        const restore = o.assetStatusBefore && !['repair', 'damaged'].includes(o.assetStatusBefore) ? o.assetStatusBefore : 'available';
        await tx.query(`UPDATE peo_assets SET status = $2, condition = coalesce($3, CASE WHEN condition IN ('damaged','unusable') THEN 'good' ELSE condition END), updated_at = now() WHERE id = $1`, [o.assetId, restore, input.assetCondition ?? null]);
      } else if (input.assetCondition) {
        await tx.query(`UPDATE peo_assets SET condition = $2, updated_at = now() WHERE id = $1`, [o.assetId, input.assetCondition]);
      }
      if (o.planId) {
        await tx.query(
          `UPDATE scm_maintenance_plans SET last_done_on = CURRENT_DATE, next_due_on = CURRENT_DATE + interval_days,
                  last_done_reading = coalesce((SELECT current_value FROM scm_asset_meters WHERE id = scm_maintenance_plans.meter_id), last_done_reading),
                  updated_at = now() WHERE id = $1`,
          [o.planId],
        );
      }
      if (o.incidentId) {
        await tx.query(`UPDATE scm_asset_incidents SET status = 'resolved', resolution = coalesce(resolution, $2), resolved_by = $3, resolved_at = now(), updated_at = now() WHERE id = $1 AND status IN ('open','in_progress')`, [o.incidentId, input.resolution, actor.userId]);
      }
      await this.event(tx, workspaceId, o.assetId, 'maintenance_completed', actor.userId, `${o.number}: ${input.resolution.slice(0, 140)}`, { orderId: id, labourCost: input.labourCost });
      await auditOf(tx, scope, 'maintenance_order', id, 'completed', input, o.number);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.UPDATE);
      const o = await this.lock(tx, workspaceId, id);
      if (!OPEN.includes(o.status)) throw new ConflictError('MAINTENANCE_STATE', `${o.number} is ${o.status}`);
      const parts = await tx.query(`SELECT 1 AS x FROM scm_maintenance_parts WHERE order_id = $1 LIMIT 1`, [id]);
      if (parts.length > 0) throw new ConflictError('MAINTENANCE_HAS_PARTS', 'Parts were issued; complete the order (or return parts through an adjustment) instead');
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.maintenance, id, actor.userId, reason);
      await tx.query(`UPDATE scm_maintenance_orders SET status = 'cancelled', resolution = $2, updated_at = now() WHERE id = $1`, [id, `Cancelled: ${reason}`]);
      if (o.assetStatusBefore) await tx.query(`UPDATE peo_assets SET status = $2, updated_at = now() WHERE id = $1 AND status = 'repair'`, [o.assetId, o.assetStatusBefore]);
      await auditOf(tx, scope, 'maintenance_order', id, 'cancelled', { reason }, o.number);
    });
  }

  /** Background: opens preventive work orders for plans due within a week. */
  async dueTick(workspaceId: string, daysAhead = 7): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const plans = await tx.query<{ id: string; assetId: string; name: string; vendorId: string | null; nextDueOn: string; assetTag: string; organizationId: string; createdBy: string | null }>(
        `SELECT p.id, p.asset_id AS "assetId", p.created_by AS "createdBy", p.name, p.vendor_id AS "vendorId", p.next_due_on::text AS "nextDueOn", a.asset_tag AS "assetTag", w.organization_id AS "organizationId"
           FROM scm_maintenance_plans p JOIN peo_assets a ON a.id = p.asset_id JOIN core_workspaces w ON w.id = p.workspace_id
           LEFT JOIN scm_asset_meters m ON m.id = p.meter_id
          WHERE p.workspace_id = $1 AND p.is_active AND a.status NOT IN ('disposed','lost','pending_disposal')
            AND (
              p.next_due_on <= CURRENT_DATE + $3::int
              OR (p.meter_id IS NOT NULL AND p.meter_interval IS NOT NULL AND m.current_value - coalesce(p.last_done_reading, 0) >= p.meter_interval)
            )
            AND NOT EXISTS (SELECT 1 FROM scm_maintenance_orders o WHERE o.plan_id = p.id AND o.status = ANY($2::text[]))
          FOR UPDATE OF p SKIP LOCKED LIMIT 200`,
        [workspaceId, OPEN, daysAhead],
      );
      const settings = await tx.query<{ prefixes: Record<string, string>; currency: string }>(`SELECT prefixes, base_currency AS currency FROM scm_settings WHERE workspace_id = $1`, [workspaceId]);
      const managers = plans.length ? await holdersOf(tx, workspaceId, S.maintenance, AccessLevel.WRITE) : [];
      let made = 0;
      for (const p of plans) {
        const requestedBy = p.createdBy ?? managers[0] ?? null;
        if (!requestedBy) continue;
        const id = randomUUID();
        const number = await nextNumber(tx, p.organizationId, 'maintenance', settings[0]?.prefixes ?? {});
        await tx.query(
          `INSERT INTO scm_maintenance_orders (id, organization_id, workspace_id, number, asset_id, plan_id, kind, priority, status, title, provider_type, vendor_id,
                                               estimate_amount, labour_cost, parts_cost, currency, scheduled_for, due_by, warranty_claim, requested_by)
           VALUES ($1,$2,$3,$4,$5,$6,'preventive','normal','scheduled',$7,$8,$9,0,0,0,$10,$11,$11,false,$12)`,
          [id, p.organizationId, workspaceId, number, p.assetId, p.id, p.name, p.vendorId ? 'vendor' : 'internal', p.vendorId, settings[0]?.currency ?? 'USD', p.nextDueOn, requestedBy],
        );
        await this.event(tx, workspaceId, p.assetId, 'maintenance_scheduled', null, `${number}: ${p.name} due ${p.nextDueOn}`, { orderId: id });
        await this.ctx.notifier.notifyMany(tx, managers, {
          workspaceId, kind: 'supply.maintenance.due', title: `${p.name} due for ${p.assetTag}`, body: `${number} scheduled for ${p.nextDueOn}`,
          actionUrl: pageLink(p.organizationId, workspaceId, `maintenance/${id}`), metadata: { orderId: id, planId: p.id },
        });
        this.ctx.emit(workspaceId, 'scm.maintenance.due', { orderId: id, number, assetId: p.assetId, dueOn: p.nextDueOn });
        made += 1;
      }
      return made;
    });
  }

  async meters(actor: Actor, workspaceId: string, assetId?: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.maintenance]);
      return tx.query(
        `SELECT m.id, m.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName", m.name, m.unit,
                m.current_value::float AS "currentValue", m.warn_at::float AS "warnAt", m.critical_at::float AS "criticalAt",
                m.last_read_at AS "lastReadAt", m.is_active AS "isActive",
                CASE
                  WHEN m.critical_at IS NOT NULL AND m.current_value >= m.critical_at THEN 'critical'
                  WHEN m.warn_at IS NOT NULL AND m.current_value >= m.warn_at THEN 'warn'
                  ELSE 'ok' END AS condition
           FROM scm_asset_meters m JOIN peo_assets a ON a.id = m.asset_id
          WHERE m.workspace_id = $1 AND ($2::uuid IS NULL OR m.asset_id = $2)
          ORDER BY a.asset_tag, m.name`,
        [workspaceId, assetId ?? null],
      );
    });
  }

  async saveMeter(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof meterBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const asset = await tx.query(`SELECT 1 FROM peo_assets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.assetId, workspaceId]);
      if (!asset.length) throw new ValidationError({ assetId: 'Unknown asset' });
      if (input.warnAt != null && input.criticalAt != null && input.warnAt > input.criticalAt) {
        throw new ValidationError({ warnAt: 'Warning threshold must be at or below the critical threshold' });
      }
      if (id) {
        const rows = await tx.query(
          `UPDATE scm_asset_meters SET asset_id = $3, name = $4, unit = $5, warn_at = $6, critical_at = $7, is_active = $8, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 RETURNING id`,
          [id, workspaceId, input.assetId, input.name, input.unit, input.warnAt ?? null, input.criticalAt ?? null, input.isActive],
        );
        if (!rows.length) throw new NotFoundError('Meter', id);
      } else {
        id = randomUUID();
        await tx.query(
          `INSERT INTO scm_asset_meters (id, workspace_id, asset_id, name, unit, warn_at, critical_at, is_active, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, workspaceId, input.assetId, input.name, input.unit, input.warnAt ?? null, input.criticalAt ?? null, input.isActive, actor.userId],
        );
      }
      await auditOf(tx, scope, 'asset_meter', id, 'saved', input, input.name);
      return { id };
    });
  }

  async recordReading(actor: Actor, workspaceId: string, meterId: string, input: z.infer<typeof meterReadingBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.maintenance, AccessLevel.WRITE);
      const meters = await tx.query<{ id: string; assetId: string; name: string; criticalAt: number | null; assetTag: string }>(
        `SELECT m.id, m.asset_id AS "assetId", m.name, m.critical_at::float AS "criticalAt", a.asset_tag AS "assetTag"
           FROM scm_asset_meters m JOIN peo_assets a ON a.id = m.asset_id
          WHERE m.id = $1 AND m.workspace_id = $2 AND m.is_active FOR UPDATE OF m`,
        [meterId, workspaceId],
      );
      const meter = meters[0];
      if (!meter) throw new NotFoundError('Meter', meterId);
      const readingId = randomUUID();
      await tx.query(
        `INSERT INTO scm_asset_meter_readings (id, workspace_id, meter_id, asset_id, value, recorded_by, note) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [readingId, workspaceId, meterId, meter.assetId, input.value, actor.userId, input.note ?? null],
      );
      await tx.query(`UPDATE scm_asset_meters SET current_value = $2, last_read_at = now(), updated_at = now() WHERE id = $1`, [meterId, input.value]);
      await this.event(tx, workspaceId, meter.assetId, 'meter_reading', actor.userId, `${meter.name}: ${input.value}`, { meterId, value: input.value });
      let opened: { id: string; number: string } | null = null;
      if (meter.criticalAt != null && input.value >= meter.criticalAt) {
        const open = await tx.query(`SELECT 1 FROM scm_maintenance_orders WHERE workspace_id = $1 AND asset_id = $2 AND status = ANY($3::text[]) LIMIT 1`, [workspaceId, meter.assetId, OPEN]);
        if (!open.length) {
          opened = await this.createTx(tx, scope, {
            assetId: meter.assetId, kind: 'corrective', priority: 'urgent', title: `${meter.assetTag} ${meter.name} critical`,
            description: `Meter ${meter.name} reached ${input.value} (critical ${meter.criticalAt}).`, providerType: 'internal',
            estimateAmount: 0, warrantyClaim: false, technicianEmployeeId: null, vendorId: null, planId: null,
            scheduledFor: null, dueBy: null, warrantyClaimRef: null,
          }, null);
        }
      }
      await auditOf(tx, scope, 'asset_meter', meterId, 'reading', { ...input, opened }, meter.name);
      return { id: readingId, value: input.value, condition: meter.criticalAt != null && input.value >= meter.criticalAt ? 'critical' : 'ok', maintenance: opened };
    });
  }

  async meterReadings(actor: Actor, workspaceId: string, meterId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.maintenance]);
      return tx.query(
        `SELECT id, value::float AS value, recorded_at AS "recordedAt", note FROM scm_asset_meter_readings
          WHERE workspace_id = $1 AND meter_id = $2 ORDER BY recorded_at DESC LIMIT 50`,
        [workspaceId, meterId],
      );
    });
  }

  nextDue(from: string, days: number) {
    return addDaysIso(from, days);
  }
}
