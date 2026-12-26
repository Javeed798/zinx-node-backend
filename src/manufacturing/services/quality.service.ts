import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty, SUPPLY_SLUGS } from '../../supply/common.js';
import type { StockLedger } from '../../supply/ledger.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, MFG_PREFIXES, MFG_SLUGS as M, mfgAudit, mfgLink, mfgScope } from '../common.js';

const checkLine = z.object({
  characteristic: z.string().trim().min(1).max(160),
  kind: z.enum(['measure', 'pass_fail', 'text']).default('pass_fail'),
  target: z.coerce.number().nullable().optional(),
  lowerLimit: z.coerce.number().nullable().optional(),
  upperLimit: z.coerce.number().nullable().optional(),
  unit: z.string().trim().max(20).nullable().optional(),
  required: z.boolean().default(true),
});
export const planBody = z.object({
  name: z.string().trim().min(2).max(160),
  itemId: z.string().uuid().nullable().optional(),
  workCenterId: z.string().uuid().nullable().optional(),
  trigger: z.enum(['operation', 'final']).default('final'),
  sampleSize: z.coerce.number().gt(0).max(1e6).default(1),
  notes: z.string().trim().max(2000).nullable().optional(),
  checks: z.array(checkLine).min(1).max(100),
});
export const planPatch = planBody.partial().extend({ isActive: z.boolean().optional() });
export const planQuery = z.object({ q: z.string().trim().max(200).optional(), active: z.enum(['true', 'false']).optional() });

export const checkQuery = z.object({
  status: z.enum(['pending', 'passed', 'failed', 'cancelled']).optional(),
  orderId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const manualCheckBody = z.object({
  planId: z.string().uuid(),
  orderId: z.string().uuid().nullable().optional(),
  itemId: z.string().uuid().nullable().optional(),
  batchId: z.string().uuid().nullable().optional(),
});
export const recordBody = z.object({
  results: z.array(z.object({
    resultId: z.string().uuid(),
    valueNum: z.coerce.number().nullable().optional(),
    valueBool: z.boolean().nullable().optional(),
    valueText: z.string().trim().max(1000).nullable().optional(),
  })).max(100),
  note: z.string().trim().max(2000).nullable().optional(),
  submit: z.boolean().default(false),
});

const SEVERITIES = ['minor', 'major', 'critical'] as const;
export const ncrBody = z.object({
  title: z.string().trim().min(3).max(200),
  source: z.enum(['production', 'inspection', 'receiving', 'customer', 'internal']).default('production'),
  severity: z.enum(SEVERITIES).default('minor'),
  itemId: z.string().uuid().nullable().optional(),
  orderId: z.string().uuid().nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  batchId: z.string().uuid().nullable().optional(),
  quantity: z.coerce.number().min(0).max(1e9).default(0),
  description: z.string().trim().max(5000).nullable().optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  dueDate: z.string().regex(ISO_DATE).nullable().optional(),
});
export const ncrPatch = z.object({
  title: z.string().trim().min(3).max(200).optional(),
  severity: z.enum(SEVERITIES).optional(),
  status: z.enum(['open', 'investigating', 'action']).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  rootCause: z.string().trim().max(5000).nullable().optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  dueDate: z.string().regex(ISO_DATE).nullable().optional(),
});
export const ncrQuery = z.object({
  status: z.enum(['open', 'investigating', 'action', 'closed', 'cancelled', 'active']).optional(),
  severity: z.enum(SEVERITIES).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const actionBody = z.object({
  kind: z.enum(['containment', 'corrective', 'preventive']),
  description: z.string().trim().min(3).max(2000),
  ownerUserId: z.string().uuid().nullable().optional(),
  dueDate: z.string().regex(ISO_DATE).nullable().optional(),
});
export const dispositionBody = z.object({
  disposition: z.enum(['scrap', 'rework', 'use_as_is', 'return_to_vendor']),
  quantity: z.coerce.number().min(0).max(1e9),
  note: z.string().trim().max(2000).nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  batchId: z.string().uuid().nullable().optional(),
});

type ResultRow = { id: string; kind: string; target: number | null; lowerLimit: number | null; upperLimit: number | null; required: boolean; valueNum: number | null; valueBool: boolean | null; valueText: string | null };

/** Pass/fail of one recorded value; null while it has not been recorded. */
export function evaluate(r: Pick<ResultRow, 'kind' | 'target' | 'lowerLimit' | 'upperLimit' | 'valueNum' | 'valueBool' | 'valueText'>): boolean | null {
  if (r.kind === 'measure') {
    if (r.valueNum === null || r.valueNum === undefined) return null;
    if (r.lowerLimit !== null && r.valueNum < r.lowerLimit) return false;
    if (r.upperLimit !== null && r.valueNum > r.upperLimit) return false;
    if (r.lowerLimit === null && r.upperLimit === null && r.target !== null) return Math.abs(r.valueNum - r.target) < 1e-9;
    return true;
  }
  if (r.kind === 'pass_fail') return r.valueBool ?? null;
  return r.valueText && r.valueText.trim() ? true : null;
}

/** Inspection plans, in-process and final quality checks, and non-conformance management. */
export class QualityService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly ledger: StockLedger,
    private readonly notifier?: PeopleNotifier,
  ) {}

  // ---- inspection plans

  async plans(actor: Actor, workspaceId: string, query: z.infer<typeof planQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.inspectionPlans);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1'];
      if (query.active === 'true') where.push('p.is_active');
      if (query.q) where.push(`(p.name ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))})`);
      return tx.query(
        `SELECT p.id, p.name, p.trigger, p.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
                p.work_center_id AS "workCenterId", w.code AS "workCenterCode", w.name AS "workCenterName",
                p.sample_size::float AS "sampleSize", p.is_active AS "isActive", p.notes, p.updated_at AS "updatedAt",
                (SELECT count(*) FROM mfg_inspection_plan_checks c WHERE c.plan_id = p.id)::int AS "checkCount",
                (SELECT count(*) FROM mfg_quality_checks q WHERE q.plan_id = p.id)::int AS "inspections",
                (SELECT count(*) FROM mfg_quality_checks q WHERE q.plan_id = p.id AND q.status = 'failed')::int AS failures
           FROM mfg_inspection_plans p
           LEFT JOIN scm_items i ON i.id = p.item_id
           LEFT JOIN mfg_work_centers w ON w.id = p.work_center_id
          WHERE ${where.join(' AND ')}
          ORDER BY p.is_active DESC, p.name`,
        p.values,
      );
    });
  }

  async plan(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.inspectionPlans);
      return this.loadPlan(tx, workspaceId, id);
    });
  }

  private async loadPlan(tx: SqlExecutor, workspaceId: string, id: string) {
    const [head] = await tx.query(
      `SELECT p.id, p.name, p.trigger, p.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
              p.work_center_id AS "workCenterId", w.code AS "workCenterCode", p.sample_size::float AS "sampleSize",
              p.is_active AS "isActive", p.notes, p.created_at AS "createdAt", p.updated_at AS "updatedAt"
         FROM mfg_inspection_plans p LEFT JOIN scm_items i ON i.id = p.item_id LEFT JOIN mfg_work_centers w ON w.id = p.work_center_id
        WHERE p.id = $1 AND p.workspace_id = $2`,
      [id, workspaceId],
    );
    if (!head) throw new NotFoundError('Inspection plan', id);
    const checks = await tx.query(
      `SELECT id, seq, characteristic, kind, target::float AS target, lower_limit::float AS "lowerLimit", upper_limit::float AS "upperLimit", unit, required
         FROM mfg_inspection_plan_checks WHERE plan_id = $1 ORDER BY seq`,
      [id],
    );
    return { ...head, checks };
  }

  private async validatePlan(tx: SqlExecutor, workspaceId: string, body: Partial<z.infer<typeof planBody>>, current?: { trigger: string; workCenterId: string | null }) {
    if (body.itemId) {
      const ok = await tx.query(`SELECT 1 FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.itemId, workspaceId]);
      if (!ok.length) throw new ValidationError({ itemId: 'Unknown item' });
    }
    if (body.workCenterId) {
      const ok = await tx.query(`SELECT 1 FROM mfg_work_centers WHERE id = $1 AND workspace_id = $2`, [body.workCenterId, workspaceId]);
      if (!ok.length) throw new ValidationError({ workCenterId: 'Unknown work center' });
    }
    const trigger = body.trigger ?? current?.trigger;
    const wc = body.workCenterId !== undefined ? body.workCenterId : current?.workCenterId;
    if (trigger === 'operation' && !wc) throw new ValidationError({ workCenterId: 'In-process plans run at a work center; pick one' });
    (body.checks ?? []).forEach((c, i) => {
      if (c.kind === 'measure' && c.lowerLimit == null && c.upperLimit == null && c.target == null) {
        throw new ValidationError({ [`checks.${i}.target`]: 'A measurement needs a target or tolerance limits' });
      }
      if (c.lowerLimit != null && c.upperLimit != null && c.lowerLimit > c.upperLimit) {
        throw new ValidationError({ [`checks.${i}.upperLimit`]: 'Upper limit is below the lower limit' });
      }
    });
  }

  private async writeChecks(tx: SqlExecutor, planId: string, checks: z.infer<typeof checkLine>[]) {
    await tx.query(`DELETE FROM mfg_inspection_plan_checks WHERE plan_id = $1`, [planId]);
    for (const [i, c] of checks.entries()) {
      await tx.query(
        `INSERT INTO mfg_inspection_plan_checks (id, plan_id, seq, characteristic, kind, target, lower_limit, upper_limit, unit, required)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [randomUUID(), planId, (i + 1) * 10, c.characteristic, c.kind, c.target ?? null, c.lowerLimit ?? null, c.upperLimit ?? null, c.unit ?? null, c.required],
      );
    }
  }

  async createPlan(actor: Actor, workspaceId: string, body: z.infer<typeof planBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.inspectionPlans);
      await this.validatePlan(tx, workspaceId, body);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO mfg_inspection_plans (id, organization_id, workspace_id, name, item_id, work_center_id, trigger, sample_size, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, scope.organizationId, workspaceId, body.name, body.itemId ?? null, body.trigger === 'operation' ? body.workCenterId : (body.workCenterId ?? null),
          body.trigger, body.sampleSize, body.notes ?? null, scope.userId],
      );
      await this.writeChecks(tx, id, body.checks);
      await mfgAudit(tx, scope, 'mfg_inspection_plan', id, 'created', { checks: body.checks.length }, body.name);
      return this.loadPlan(tx, workspaceId, id);
    });
  }

  async updatePlan(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof planPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.inspectionPlans);
      const rows = await tx.query<{ trigger: string; workCenterId: string | null; name: string }>(
        `SELECT trigger, work_center_id AS "workCenterId", name FROM mfg_inspection_plans WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Inspection plan', id);
      await this.validatePlan(tx, workspaceId, body, rows[0]);
      const p = new Params([id]);
      const sets = Object.entries({
        name: body.name, item_id: body.itemId, work_center_id: body.workCenterId, trigger: body.trigger,
        sample_size: body.sampleSize, notes: body.notes, is_active: body.isActive,
      }).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${p.add(v)}`);
      await tx.query(`UPDATE mfg_inspection_plans SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1`, p.values);
      if (body.checks) await this.writeChecks(tx, id, body.checks);
      await mfgAudit(tx, scope, 'mfg_inspection_plan', id, 'updated', { ...body, checks: body.checks?.length }, body.name ?? rows[0].name);
      return this.loadPlan(tx, workspaceId, id);
    });
  }

  // ---- checks

  /** Release hook: one pending check per applicable plan (final, and per matching operation). Idempotent. */
  readonly onOrderReleased = async (tx: SqlExecutor, scope: SupplyScope, orderId: string): Promise<void> => {
    const targets = await tx.query<{ planId: string; operationId: string | null; trigger: string; sampleSize: number; itemId: string }>(
      `SELECT p.id AS "planId", NULL::uuid AS "operationId", 'final' AS trigger, p.sample_size::float AS "sampleSize", o.item_id AS "itemId"
         FROM mfg_production_orders o JOIN mfg_inspection_plans p ON p.workspace_id = o.workspace_id AND p.is_active AND p.trigger = 'final'
          AND (p.item_id IS NULL OR p.item_id = o.item_id)
        WHERE o.id = $1
       UNION ALL
       SELECT p.id, op.id, 'operation', p.sample_size::float, o.item_id
         FROM mfg_production_orders o JOIN mfg_order_operations op ON op.order_id = o.id
         JOIN mfg_inspection_plans p ON p.workspace_id = o.workspace_id AND p.is_active AND p.trigger = 'operation'
          AND p.work_center_id = op.work_center_id AND (p.item_id IS NULL OR p.item_id = o.item_id)
        WHERE o.id = $1`,
      [orderId],
    );
    for (const t of targets) {
      const exists = await tx.query(
        `SELECT 1 FROM mfg_quality_checks WHERE plan_id = $1 AND order_id = $2 AND operation_id IS NOT DISTINCT FROM $3 AND status <> 'cancelled' AND trigger <> 'manual'`,
        [t.planId, orderId, t.operationId],
      );
      if (exists.length) continue;
      await this.insertCheck(tx, scope, { planId: t.planId, orderId, operationId: t.operationId, itemId: t.itemId, trigger: t.trigger, sampleSize: t.sampleSize, batchId: null });
    }
  };

  private async insertCheck(
    tx: SqlExecutor,
    scope: SupplyScope,
    c: { planId: string; orderId: string | null; operationId: string | null; itemId: string; trigger: string; sampleSize: number; batchId: string | null },
  ) {
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'mfg_qc', MFG_PREFIXES);
    await tx.query(
      `INSERT INTO mfg_quality_checks (id, organization_id, workspace_id, number, plan_id, order_id, operation_id, item_id, batch_id, trigger, sample_size, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, scope.organizationId, scope.workspaceId, number, c.planId, c.orderId, c.operationId, c.itemId, c.batchId, c.trigger, c.sampleSize, scope.userId],
    );
    await tx.query(
      `INSERT INTO mfg_quality_results (id, check_id, plan_check_id, seq, characteristic, kind, target, lower_limit, upper_limit, unit, required)
       SELECT gen_random_uuid(), $1, c.id, c.seq, c.characteristic, c.kind, c.target, c.lower_limit, c.upper_limit, c.unit, c.required
         FROM mfg_inspection_plan_checks c WHERE c.plan_id = $2`,
      [id, c.planId],
    );
    await mfgAudit(tx, scope, 'mfg_quality_check', id, 'created', { planId: c.planId, orderId: c.orderId, trigger: c.trigger }, number);
    return { id, number };
  }

  async checks(actor: Actor, workspaceId: string, query: z.infer<typeof checkQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.qualityChecks);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['q.workspace_id = $1'];
      if (query.status) where.push(`q.status = ${p.add(query.status)}`);
      if (query.orderId) where.push(`q.order_id = ${p.add(query.orderId)}`);
      if (query.q) where.push(`(q.number ILIKE ${p.add(contains(query.q))} OR o.number ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))} OR pl.name ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const from = `FROM mfg_quality_checks q JOIN mfg_inspection_plans pl ON pl.id = q.plan_id JOIN scm_items i ON i.id = q.item_id
                    LEFT JOIN mfg_production_orders o ON o.id = q.order_id LEFT JOIN mfg_order_operations op ON op.id = q.operation_id`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total ${from} WHERE ${clause}`, p.values);
      const [stats] = await tx.query(
        `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'passed' AND inspected_at > now() - interval '30 days')::int AS "passed30",
                count(*) FILTER (WHERE status = 'failed' AND inspected_at > now() - interval '30 days')::int AS "failed30"
           FROM mfg_quality_checks WHERE workspace_id = $1`,
        [workspaceId],
      );
      const items = await tx.query(
        `SELECT q.id, q.number, q.status, q.trigger, q.plan_id AS "planId", pl.name AS "planName", q.order_id AS "orderId", o.number AS "orderNumber",
                q.operation_id AS "operationId", op.seq AS "operationSeq", op.name AS "operationName", q.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
                q.sample_size::float AS "sampleSize", q.inspected_at AS "inspectedAt", q.ncr_id AS "ncrId", q.created_at AS "createdAt",
                (SELECT count(*) FROM mfg_quality_results r WHERE r.check_id = q.id)::int AS "resultCount",
                (SELECT count(*) FROM mfg_quality_results r WHERE r.check_id = q.id AND r.passed = false)::int AS "failCount"
           ${from} WHERE ${clause}
          ORDER BY (q.status = 'pending') DESC, q.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { ...paged(items, count?.total ?? 0, page), stats };
    });
  }

  async check(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.qualityChecks);
      return this.loadCheck(tx, workspaceId, id);
    });
  }

  private async loadCheck(tx: SqlExecutor, workspaceId: string, id: string) {
    const [head] = await tx.query(
      `SELECT q.id, q.number, q.status, q.trigger, q.plan_id AS "planId", pl.name AS "planName", q.order_id AS "orderId", o.number AS "orderNumber",
              q.operation_id AS "operationId", op.name AS "operationName", q.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
              q.batch_id AS "batchId", b.batch_no AS "batchNo", q.sample_size::float AS "sampleSize", q.result_note AS "resultNote",
              q.inspected_at AS "inspectedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "inspectedByName",
              q.ncr_id AS "ncrId", n.number AS "ncrNumber", q.created_at AS "createdAt"
         FROM mfg_quality_checks q JOIN mfg_inspection_plans pl ON pl.id = q.plan_id JOIN scm_items i ON i.id = q.item_id
         LEFT JOIN mfg_production_orders o ON o.id = q.order_id LEFT JOIN mfg_order_operations op ON op.id = q.operation_id
         LEFT JOIN scm_batches b ON b.id = q.batch_id LEFT JOIN core_users u ON u.id = q.inspected_by LEFT JOIN mfg_ncrs n ON n.id = q.ncr_id
        WHERE q.id = $1 AND q.workspace_id = $2`,
      [id, workspaceId],
    );
    if (!head) throw new NotFoundError('Quality check', id);
    const results = await tx.query(
      `SELECT id, seq, characteristic, kind, target::float AS target, lower_limit::float AS "lowerLimit", upper_limit::float AS "upperLimit", unit, required,
              value_num::float AS "valueNum", value_bool AS "valueBool", value_text AS "valueText", passed
         FROM mfg_quality_results WHERE check_id = $1 ORDER BY seq`,
      [id],
    );
    return { ...head, results };
  }

  async createManualCheck(actor: Actor, workspaceId: string, body: z.infer<typeof manualCheckBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.qualityChecks);
      const [plan] = await tx.query<{ itemId: string | null; sampleSize: number; active: boolean }>(
        `SELECT item_id AS "itemId", sample_size::float AS "sampleSize", is_active AS active FROM mfg_inspection_plans WHERE id = $1 AND workspace_id = $2`,
        [body.planId, workspaceId],
      );
      if (!plan || !plan.active) throw new ValidationError({ planId: 'Pick an active inspection plan' });
      let itemId = body.itemId ?? plan.itemId;
      if (body.orderId) {
        const [o] = await tx.query<{ itemId: string }>(`SELECT item_id AS "itemId" FROM mfg_production_orders WHERE id = $1 AND workspace_id = $2`, [body.orderId, workspaceId]);
        if (!o) throw new ValidationError({ orderId: 'Unknown production order' });
        itemId = itemId ?? o.itemId;
      }
      if (!itemId) throw new ValidationError({ itemId: 'Which item is being inspected?' });
      const item = await tx.query(`SELECT 1 FROM scm_items WHERE id = $1 AND workspace_id = $2`, [itemId, workspaceId]);
      if (!item.length) throw new ValidationError({ itemId: 'Unknown item' });
      if (body.batchId) {
        const b = await tx.query(`SELECT 1 FROM scm_batches WHERE id = $1 AND item_id = $2`, [body.batchId, itemId]);
        if (!b.length) throw new ValidationError({ batchId: 'That batch does not belong to this item' });
      }
      const created = await this.insertCheck(tx, scope, {
        planId: body.planId, orderId: body.orderId ?? null, operationId: null, itemId, trigger: 'manual', sampleSize: plan.sampleSize, batchId: body.batchId ?? null,
      });
      return this.loadCheck(tx, workspaceId, created.id);
    });
  }

  /** Saves measurements; on submit every required value must be present, and a failure raises an NCR. */
  async record(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof recordBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.qualityChecks);
      const [head] = await tx.query<{ status: string; number: string; orderId: string | null; itemId: string; batchId: string | null; sampleSize: number; planName: string; warehouseId: string | null }>(
        `SELECT q.status, q.number, q.order_id AS "orderId", q.item_id AS "itemId", q.batch_id AS "batchId", q.sample_size::float AS "sampleSize",
                pl.name AS "planName", o.warehouse_id AS "warehouseId"
           FROM mfg_quality_checks q JOIN mfg_inspection_plans pl ON pl.id = q.plan_id LEFT JOIN mfg_production_orders o ON o.id = q.order_id
          WHERE q.id = $1 AND q.workspace_id = $2 FOR UPDATE OF q`,
        [id, workspaceId],
      );
      if (!head) throw new NotFoundError('Quality check', id);
      if (head.status !== 'pending') throw new ConflictError('MFG_CHECK_STATE', `This check is already ${head.status}`);
      const results = await tx.query<ResultRow>(
        `SELECT id, kind, target::float AS target, lower_limit::float AS "lowerLimit", upper_limit::float AS "upperLimit", required,
                value_num::float AS "valueNum", value_bool AS "valueBool", value_text AS "valueText"
           FROM mfg_quality_results WHERE check_id = $1 FOR UPDATE`,
        [id],
      );
      const byId = new Map(results.map((r) => [r.id, r]));
      for (const [i, input] of body.results.entries()) {
        const r = byId.get(input.resultId);
        if (!r) throw new ValidationError({ [`results.${i}.resultId`]: 'Not a characteristic of this check' });
        if (input.valueNum !== undefined) r.valueNum = input.valueNum;
        if (input.valueBool !== undefined) r.valueBool = input.valueBool;
        if (input.valueText !== undefined) r.valueText = input.valueText;
      }
      const evaluated = results.map((r) => ({ ...r, passed: evaluate(r) }));
      await tx.query(
        `UPDATE mfg_quality_results r SET value_num = u.vn, value_bool = u.vb, value_text = u.vt, passed = u.p
           FROM unnest($1::uuid[], $2::numeric[], $3::boolean[], $4::text[], $5::boolean[]) AS u(id, vn, vb, vt, p) WHERE r.id = u.id`,
        [evaluated.map((r) => r.id), evaluated.map((r) => r.valueNum), evaluated.map((r) => r.valueBool), evaluated.map((r) => r.valueText), evaluated.map((r) => r.passed)],
      );
      if (body.note !== undefined) await tx.query(`UPDATE mfg_quality_checks SET result_note = $2, updated_at = now() WHERE id = $1`, [id, body.note]);
      if (!body.submit) return this.loadCheck(tx, workspaceId, id);

      const missing = evaluated.filter((r) => r.required && r.passed === null);
      if (missing.length) throw new ValidationError({ results: `${missing.length} required characteristic(s) have no result yet` });
      const failed = evaluated.some((r) => r.passed === false);
      await tx.query(
        `UPDATE mfg_quality_checks SET status = $2, inspected_by = $3, inspected_at = now(), updated_at = now() WHERE id = $1`,
        [id, failed ? 'failed' : 'passed', scope.userId],
      );
      if (failed) {
        const ncr = await this.insertNcr(tx, scope, {
          title: `${head.planName} failed (${head.number})`, source: 'inspection', severity: 'major', itemId: head.itemId, orderId: head.orderId,
          warehouseId: head.warehouseId, batchId: head.batchId, quantity: head.sampleSize,
          description: `Raised automatically from quality check ${head.number}. ${body.note ?? ''}`.trim(), ownerUserId: null, dueDate: null,
        }, id);
        await tx.query(`UPDATE mfg_quality_checks SET ncr_id = $2 WHERE id = $1`, [id, ncr.id]);
      }
      await mfgAudit(tx, scope, 'mfg_quality_check', id, failed ? 'failed' : 'passed', {}, head.number);
      return this.loadCheck(tx, workspaceId, id);
    });
  }

  async cancelCheck(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.qualityChecks);
      const rows = await tx.query<{ number: string }>(
        `UPDATE mfg_quality_checks SET status = 'cancelled', updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'pending' RETURNING number`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new ConflictError('MFG_CHECK_STATE', 'Only pending checks can be cancelled');
      await mfgAudit(tx, scope, 'mfg_quality_check', id, 'cancelled', {}, rows[0].number);
      return this.loadCheck(tx, workspaceId, id);
    });
  }

  /** Quality state of an order for the order sheet and output warnings. */
  async orderQuality(actor: Actor, workspaceId: string, orderId: string) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.orders);
      return tx.query(
        `SELECT q.id, q.number, q.status, q.trigger, pl.name AS "planName", op.name AS "operationName", q.ncr_id AS "ncrId"
           FROM mfg_quality_checks q JOIN mfg_inspection_plans pl ON pl.id = q.plan_id LEFT JOIN mfg_order_operations op ON op.id = q.operation_id
          WHERE q.order_id = $1 AND q.workspace_id = $2 AND q.status <> 'cancelled' ORDER BY q.trigger DESC, op.seq NULLS LAST`,
        [orderId, workspaceId],
      );
    });
  }

  // ---- non-conformance

  private async insertNcr(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof ncrBody>, checkId: string | null = null) {
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'mfg_ncr', MFG_PREFIXES);
    await tx.query(
      `INSERT INTO mfg_ncrs (id, organization_id, workspace_id, number, title, source, severity, item_id, order_id, check_id, warehouse_id, batch_id,
                             quantity, description, owner_user_id, due_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, scope.organizationId, scope.workspaceId, number, body.title, body.source, body.severity, body.itemId ?? null, body.orderId ?? null, checkId,
        body.warehouseId ?? null, body.batchId ?? null, body.quantity, body.description ?? null, body.ownerUserId ?? null, body.dueDate ?? null, scope.userId],
    );
    await mfgAudit(tx, scope, 'mfg_ncr', id, 'created', { severity: body.severity, source: body.source }, number);
    if (this.notifier && body.ownerUserId) {
      await this.notifier.notify(tx, {
        userId: body.ownerUserId, workspaceId: scope.workspaceId, kind: 'mfg.ncr.assigned', title: `${number} assigned to you`,
        body: body.title, actionUrl: mfgLink(scope, `ncr?open=${id}`), metadata: { ncrId: id }, actorId: scope.userId,
      });
    }
    return { id, number };
  }

  private async validateNcrRefs(tx: SqlExecutor, workspaceId: string, body: Partial<z.infer<typeof ncrBody>>) {
    const checks: [string | null | undefined, string, string][] = [
      [body.itemId, `SELECT 1 FROM scm_items WHERE id = $1 AND workspace_id = $2`, 'itemId'],
      [body.orderId, `SELECT 1 FROM mfg_production_orders WHERE id = $1 AND workspace_id = $2`, 'orderId'],
      [body.warehouseId, `SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2`, 'warehouseId'],
      [body.batchId, `SELECT 1 FROM scm_batches WHERE id = $1 AND workspace_id = $2`, 'batchId'],
      [body.ownerUserId, `SELECT 1 FROM core_members WHERE user_id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, 'ownerUserId'],
    ];
    for (const [value, sql, field] of checks) {
      if (!value) continue;
      const ok = await tx.query(sql, [value, workspaceId]);
      if (!ok.length) throw new ValidationError({ [field]: 'Not found in this workspace' });
    }
  }

  async ncrs(actor: Actor, workspaceId: string, query: z.infer<typeof ncrQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['n.workspace_id = $1'];
      if (query.status === 'active') where.push(`n.status IN ('open','investigating','action')`);
      else if (query.status) where.push(`n.status = ${p.add(query.status)}`);
      if (query.severity) where.push(`n.severity = ${p.add(query.severity)}`);
      if (query.q) where.push(`(n.number ILIKE ${p.add(contains(query.q))} OR n.title ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM mfg_ncrs n LEFT JOIN scm_items i ON i.id = n.item_id WHERE ${clause}`, p.values);
      const [stats] = await tx.query(
        `SELECT count(*) FILTER (WHERE status IN ('open','investigating','action'))::int AS active,
                count(*) FILTER (WHERE status IN ('open','investigating','action') AND severity = 'critical')::int AS critical,
                count(*) FILTER (WHERE status IN ('open','investigating','action') AND due_date < current_date)::int AS overdue,
                coalesce(sum(scrapped_value) FILTER (WHERE closed_at > now() - interval '90 days'), 0)::float AS "scrapValue90",
                coalesce(avg(extract(epoch FROM (closed_at - created_at)) / 86400) FILTER (WHERE status = 'closed'), 0)::float AS "avgDaysToClose"
           FROM mfg_ncrs WHERE workspace_id = $1`,
        [workspaceId],
      );
      const items = await tx.query(
        `SELECT n.id, n.number, n.title, n.source, n.severity, n.status, n.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
                n.order_id AS "orderId", o.number AS "orderNumber", n.quantity::float AS quantity, n.disposition, n.due_date::text AS "dueDate",
                (n.status IN ('open','investigating','action') AND n.due_date < current_date) AS overdue,
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName", n.created_at AS "createdAt",
                (SELECT count(*) FROM mfg_ncr_actions a WHERE a.ncr_id = n.id AND a.status = 'open')::int AS "openActions"
           FROM mfg_ncrs n LEFT JOIN scm_items i ON i.id = n.item_id LEFT JOIN mfg_production_orders o ON o.id = n.order_id
           LEFT JOIN core_users u ON u.id = n.owner_user_id
          WHERE ${clause}
          ORDER BY (n.status IN ('closed','cancelled')), CASE n.severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 ELSE 2 END, n.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { ...paged(items, count?.total ?? 0, page), stats, currency: scope.settings.baseCurrency };
    });
  }

  async ncr(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      return this.loadNcr(tx, scope, id);
    });
  }

  private async loadNcr(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [head] = await tx.query(
      `SELECT n.id, n.number, n.title, n.source, n.severity, n.status, n.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName", u2.code AS uom,
              n.order_id AS "orderId", o.number AS "orderNumber", n.check_id AS "checkId", q.number AS "checkNumber",
              n.warehouse_id AS "warehouseId", w.name AS "warehouseName", n.batch_id AS "batchId", b.batch_no AS "batchNo",
              n.quantity::float AS quantity, n.description, n.root_cause AS "rootCause", n.disposition, n.disposition_note AS "dispositionNote",
              n.disposed_qty::float AS "disposedQty", n.scrapped_value::float AS "scrappedValue", n.owner_user_id AS "ownerUserId",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName", n.due_date::text AS "dueDate", n.closed_at AS "closedAt",
              n.created_at AS "createdAt", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName"
         FROM mfg_ncrs n LEFT JOIN scm_items i ON i.id = n.item_id LEFT JOIN scm_uoms u2 ON u2.id = i.stock_uom_id
         LEFT JOIN mfg_production_orders o ON o.id = n.order_id LEFT JOIN mfg_quality_checks q ON q.id = n.check_id
         LEFT JOIN scm_warehouses w ON w.id = n.warehouse_id LEFT JOIN scm_batches b ON b.id = n.batch_id
         LEFT JOIN core_users u ON u.id = n.owner_user_id LEFT JOIN core_users cu ON cu.id = n.created_by
        WHERE n.id = $1 AND n.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!head) throw new NotFoundError('Non-conformance report', id);
    const actions = await tx.query(
      `SELECT a.id, a.kind, a.description, a.owner_user_id AS "ownerUserId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName",
              a.due_date::text AS "dueDate", a.status, a.done_at AS "doneAt", (a.status = 'open' AND a.due_date < current_date) AS overdue
         FROM mfg_ncr_actions a LEFT JOIN core_users u ON u.id = a.owner_user_id WHERE a.ncr_id = $1 ORDER BY a.created_at`,
      [id],
    );
    return { ...head, actions, canDispose: this.canDispose(scope), currency: scope.settings.baseCurrency };
  }

  private canDispose(scope: SupplyScope) {
    return this.access.can(scope, SUPPLY_SLUGS.capStockPost, AccessLevel.WRITE) || this.access.can(scope, M.ncr, AccessLevel.DELETE);
  }

  async createNcr(actor: Actor, workspaceId: string, body: z.infer<typeof ncrBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      await this.validateNcrRefs(tx, workspaceId, body);
      const { id } = await this.insertNcr(tx, scope, body);
      return this.loadNcr(tx, scope, id);
    });
  }

  private async lockNcr(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; number: string; status: string; severity: string; itemId: string | null; warehouseId: string | null; batchId: string | null; quantity: number; disposedQty: number; rootCause: string | null; disposition: string | null; title: string }>(
      `SELECT id, number, status, severity, item_id AS "itemId", warehouse_id AS "warehouseId", batch_id AS "batchId", quantity::float AS quantity,
              disposed_qty::float AS "disposedQty", root_cause AS "rootCause", disposition, title
         FROM mfg_ncrs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Non-conformance report', id);
    return rows[0];
  }

  private assertOpen(ncr: { status: string; number: string }) {
    if (['closed', 'cancelled'].includes(ncr.status)) throw new ConflictError('MFG_NCR_STATE', `${ncr.number} is ${ncr.status}`);
  }

  async updateNcr(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof ncrPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      await this.validateNcrRefs(tx, workspaceId, { ownerUserId: body.ownerUserId });
      const p = new Params([id]);
      const sets = Object.entries({
        title: body.title, severity: body.severity, status: body.status, description: body.description, root_cause: body.rootCause,
        owner_user_id: body.ownerUserId, due_date: body.dueDate,
      }).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${p.add(v)}`);
      await tx.query(`UPDATE mfg_ncrs SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1`, p.values);
      if (this.notifier && body.ownerUserId) {
        await this.notifier.notify(tx, {
          userId: body.ownerUserId, workspaceId, kind: 'mfg.ncr.assigned', title: `${ncr.number} assigned to you`, body: ncr.title,
          actionUrl: mfgLink(scope, `ncr?open=${id}`), metadata: { ncrId: id }, actorId: scope.userId,
        });
      }
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'updated', body, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }

  async addAction(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof actionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      await this.validateNcrRefs(tx, workspaceId, { ownerUserId: body.ownerUserId });
      const actionId = randomUUID();
      await tx.query(
        `INSERT INTO mfg_ncr_actions (id, ncr_id, workspace_id, kind, description, owner_user_id, due_date) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [actionId, id, workspaceId, body.kind, body.description, body.ownerUserId ?? null, body.dueDate ?? null],
      );
      if (ncr.status === 'open' || ncr.status === 'investigating') await tx.query(`UPDATE mfg_ncrs SET status = 'action', updated_at = now() WHERE id = $1`, [id]);
      if (this.notifier && body.ownerUserId) {
        await this.notifier.notify(tx, {
          userId: body.ownerUserId, workspaceId, kind: 'mfg.ncr.action', title: `Action on ${ncr.number}`, body: body.description,
          actionUrl: mfgLink(scope, `ncr?open=${id}`), metadata: { ncrId: id, actionId }, actorId: scope.userId,
        });
      }
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'action_added', { kind: body.kind }, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }

  async completeAction(actor: Actor, workspaceId: string, id: string, actionId: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      const rows = await tx.query(
        `UPDATE mfg_ncr_actions SET status = 'done', done_at = now(), done_by = $3 WHERE id = $1 AND ncr_id = $2 AND status = 'open' RETURNING id`,
        [actionId, id, scope.userId],
      );
      if (!rows.length) throw new ConflictError('MFG_NCR_ACTION', 'That action is already done or does not exist');
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'action_done', { actionId }, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }

  /**
   * Records what happens to the non-conforming quantity. Scrap writes the stock off through
   * the ledger (bucket on_hand, reason `quality`), so it needs stock-post authority.
   */
  async dispose(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof dispositionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      if (ncr.disposition) throw new ConflictError('MFG_NCR_DISPOSED', `${ncr.number} already has a disposition (${ncr.disposition.replace(/_/g, ' ')})`);
      if (ncr.quantity > 0 && body.quantity > ncr.quantity + 1e-9) throw new ValidationError({ quantity: `Only ${ncr.quantity} is non-conforming` });
      let value = 0;
      if (body.disposition === 'scrap' && body.quantity > 0) {
        if (!this.canDispose(scope)) throw new AuthorizationError('MFG_NCR_FORBIDDEN', 'Scrapping stock needs the stock-post permission or quality-manager access');
        const warehouseId = body.warehouseId ?? ncr.warehouseId;
        if (!ncr.itemId || !warehouseId) throw new ValidationError({ warehouseId: 'Scrapping needs the item and the warehouse holding it' });
        const batchId = body.batchId !== undefined ? body.batchId : ncr.batchId;
        const posted = await this.ledger.post(
          tx,
          { organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, settings: scope.settings },
          [{
            itemId: ncr.itemId, warehouseId, locationId: body.locationId ?? null, batchId: batchId ?? null, bucket: 'on_hand', quantity: -qty(body.quantity),
            movementType: 'adjustment', reasonCode: 'quality', reason: `Scrapped under ${ncr.number}`, sourceType: 'mfg_ncr', sourceId: id, sourceRef: ncr.number,
          }],
        );
        value = money(-posted.reduce((s, l) => s + l.totalValue, 0));
      }
      await tx.query(
        `UPDATE mfg_ncrs SET disposition = $2, disposed_qty = $3, disposition_note = $4, scrapped_value = $5,
                warehouse_id = coalesce($6, warehouse_id), updated_at = now() WHERE id = $1`,
        [id, body.disposition, qty(body.quantity), body.note ?? null, value, body.warehouseId ?? null],
      );
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'disposed', { disposition: body.disposition, quantity: body.quantity, value }, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }

  async closeNcr(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      if (!ncr.rootCause?.trim()) throw new ValidationError({ rootCause: 'Record the root cause before closing' });
      if (!ncr.disposition) throw new ValidationError({ disposition: 'Record the disposition before closing' });
      const [a] = await tx.query<{ open: number; corrective: number }>(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE kind = 'corrective')::int AS corrective FROM mfg_ncr_actions WHERE ncr_id = $1`,
        [id],
      );
      if ((a?.open ?? 0) > 0) throw new ConflictError('MFG_NCR_ACTIONS_OPEN', `${a!.open} action(s) are still open`);
      if (ncr.severity !== 'minor' && (a?.corrective ?? 0) === 0) throw new ValidationError({ actions: `${ncr.severity} non-conformances need at least one corrective action` });
      await tx.query(`UPDATE mfg_ncrs SET status = 'closed', closed_at = now(), closed_by = $2, updated_at = now() WHERE id = $1`, [id, scope.userId]);
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'closed', {}, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }

  async cancelNcr(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.ncr);
      const ncr = await this.lockNcr(tx, workspaceId, id);
      this.assertOpen(ncr);
      if (ncr.disposition === 'scrap' && ncr.disposedQty > 0) throw new ConflictError('MFG_NCR_DISPOSED', 'Stock was already scrapped under this report; close it instead');
      await tx.query(`UPDATE mfg_ncrs SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_ncr', id, 'cancelled', {}, ncr.number);
      return this.loadNcr(tx, scope, id);
    });
  }
}
