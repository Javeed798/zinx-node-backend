import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { MFG_SLUGS as M, mfgAudit, mfgScope, recostOrderOperations } from '../common.js';

const REASON_KINDS = ['scrap', 'downtime'] as const;
const CATEGORIES = ['breakdown', 'changeover', 'material', 'quality', 'planned', 'labour', 'other'] as const;

export const reasonBody = z.object({
  kind: z.enum(REASON_KINDS),
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(120),
  category: z.enum(CATEGORIES).default('other'),
  isPlanned: z.boolean().default(false),
});
export const reasonPatch = reasonBody.omit({ kind: true }).partial().extend({ isActive: z.boolean().optional() });
export const reasonQuery = z.object({ kind: z.enum(REASON_KINDS).optional(), all: z.enum(['true', 'false']).optional() });

export const terminalQuery = z.object({ workCenterId: z.string().uuid().optional() });
export const startBody = z.object({ kind: z.enum(['setup', 'run']).default('run') });
export const stopBody = z.object({
  goodQty: z.coerce.number().min(0).max(1e9).default(0),
  scrapQty: z.coerce.number().min(0).max(1e9).default(0),
  scrapReasonId: z.string().uuid().nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  finish: z.boolean().default(false),
});
export const downtimeStartBody = z.object({
  workCenterId: z.string().uuid(),
  reasonId: z.string().uuid(),
  orderId: z.string().uuid().nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  /** Back-dated entry: both ends given means the stop already happened. */
  startedAt: z.string().datetime().nullable().optional(),
  endedAt: z.string().datetime().nullable().optional(),
});
export const downtimeEndBody = z.object({ note: z.string().trim().max(1000).nullable().optional() });
export const downtimeQuery = z.object({
  workCenterId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  open: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

const DEFAULT_REASONS: readonly { kind: (typeof REASON_KINDS)[number]; code: string; name: string; category: (typeof CATEGORIES)[number]; planned?: boolean }[] = [
  { kind: 'downtime', code: 'BRK', name: 'Machine breakdown', category: 'breakdown' },
  { kind: 'downtime', code: 'CHG', name: 'Changeover / setup', category: 'changeover' },
  { kind: 'downtime', code: 'MAT', name: 'Waiting for material', category: 'material' },
  { kind: 'downtime', code: 'QLT', name: 'Quality hold', category: 'quality' },
  { kind: 'downtime', code: 'OPR', name: 'No operator', category: 'labour' },
  { kind: 'downtime', code: 'PM', name: 'Planned maintenance', category: 'planned', planned: true },
  { kind: 'downtime', code: 'BRKS', name: 'Scheduled break', category: 'planned', planned: true },
  { kind: 'scrap', code: 'DIM', name: 'Out of tolerance', category: 'quality' },
  { kind: 'scrap', code: 'DMG', name: 'Damaged in handling', category: 'other' },
  { kind: 'scrap', code: 'MATD', name: 'Defective material', category: 'material' },
  { kind: 'scrap', code: 'SET', name: 'Setup scrap', category: 'changeover' },
];

const MINUTES_SINCE = (col: string) => `round((extract(epoch FROM (now() - ${col})) / 60)::numeric, 2)`;

/** Shop-floor execution: operator timers per operation, good/scrap reporting with reasons, and downtime. */
export class ShopFloorService {
  private readonly seeded = new Set<string>();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private async ensureReasons(tx: SqlExecutor, workspaceId: string) {
    if (this.seeded.has(workspaceId)) return;
    for (const r of DEFAULT_REASONS) {
      await tx.query(
        `INSERT INTO mfg_reason_codes (id, workspace_id, kind, code, name, category, is_planned)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id, kind, lower(code)) DO NOTHING`,
        [randomUUID(), workspaceId, r.kind, r.code, r.name, r.category, r.planned ?? false],
      );
    }
    this.seeded.add(workspaceId);
  }

  // ---- reason codes

  async reasons(actor: Actor, workspaceId: string, query: z.infer<typeof reasonQuery>) {
    return this.sql.run(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      await this.ensureReasons(tx, workspaceId);
      return tx.query(
        `SELECT id, kind, code, name, category, is_planned AS "isPlanned", is_active AS "isActive",
                (SELECT count(*) FROM mfg_downtime d WHERE d.reason_id = r.id)::int
                  + (SELECT count(*) FROM mfg_time_logs t WHERE t.scrap_reason_id = r.id)::int AS uses
           FROM mfg_reason_codes r
          WHERE workspace_id = $1 AND ($2::text IS NULL OR kind = $2) AND ($3 OR is_active)
          ORDER BY kind, is_active DESC, code`,
        [workspaceId, query.kind ?? null, query.all === 'true'],
      );
    });
  }

  async createReason(actor: Actor, workspaceId: string, body: z.infer<typeof reasonBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.reasonCodes);
      await this.ensureReasons(tx, workspaceId);
      const id = randomUUID();
      const rows = await tx.query(
        `INSERT INTO mfg_reason_codes (id, workspace_id, kind, code, name, category, is_planned)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id, kind, lower(code)) DO NOTHING RETURNING id`,
        [id, workspaceId, body.kind, body.code.toUpperCase(), body.name, body.category, body.kind === 'downtime' && body.isPlanned],
      );
      if (!rows.length) throw new ConflictError('MFG_REASON_CODE', `Code ${body.code.toUpperCase()} already exists`);
      await mfgAudit(tx, scope, 'mfg_reason_code', id, 'created', body, body.code);
      return { id };
    });
  }

  async updateReason(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof reasonPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.reasonCodes);
      const p = new Params([id, workspaceId]);
      const sets = Object.entries({ code: body.code?.toUpperCase(), name: body.name, category: body.category, is_planned: body.isPlanned, is_active: body.isActive })
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${p.add(v)}`);
      if (!sets.length) return { id };
      const rows = await tx.query(`UPDATE mfg_reason_codes SET ${sets.join(', ')} WHERE id = $1 AND workspace_id = $2 RETURNING code`, p.values).catch((e: unknown) => {
        if ((e as { code?: string }).code === '23505') throw new ConflictError('MFG_REASON_CODE', 'That code is already used');
        throw e;
      });
      if (!rows.length) throw new NotFoundError('Reason code', id);
      await mfgAudit(tx, scope, 'mfg_reason_code', id, 'updated', body);
      return { id };
    });
  }

  // ---- terminal

  /** Everything an operator screen needs for one or all work centers, in dispatch order. */
  async terminal(actor: Actor, workspaceId: string, query: z.infer<typeof terminalQuery>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      await this.ensureReasons(tx, workspaceId);
      const centers = await tx.query<{ id: string }>(
        `SELECT w.id, w.code, w.name, w.kind, w.hours_per_day::float AS "hoursPerDay",
                d.id AS "downtimeId", d.started_at AS "downSince", r.name AS "downReason", r.is_planned AS "downPlanned",
                (SELECT count(*) FROM mfg_time_logs t WHERE t.work_center_id = w.id AND t.ended_at IS NULL)::int AS "activeLogs"
           FROM mfg_work_centers w
           LEFT JOIN mfg_downtime d ON d.work_center_id = w.id AND d.ended_at IS NULL
           LEFT JOIN mfg_reason_codes r ON r.id = d.reason_id
          WHERE w.workspace_id = $1 AND w.is_active AND ($2::uuid IS NULL OR w.id = $2)
          ORDER BY w.code`,
        [workspaceId, query.workCenterId ?? null],
      );
      const queue = await tx.query(
        `SELECT op.id, op.seq, op.name, op.status, op.work_center_id AS "workCenterId",
                op.planned_minutes::float AS "plannedMinutes", op.actual_minutes::float AS "actualMinutes",
                op.good_qty::float AS "goodQty", op.scrap_qty::float AS "scrapQty",
                op.scheduled_start AS "scheduledStart", op.scheduled_end AS "scheduledEnd",
                o.id AS "orderId", o.number AS "orderNumber", o.priority, o.due_date::text AS "dueDate",
                o.quantity::float AS "orderQty", o.produced_qty::float AS "producedQty", o.status AS "orderStatus",
                i.sku AS "itemSku", i.name AS "itemName", u.code AS uom,
                (o.due_date < current_date) AS late,
                coalesce((SELECT bool_and(p.status = 'done') FROM mfg_order_operations p WHERE p.order_id = o.id AND p.seq < op.seq), true) AS "previousDone",
                NOT EXISTS (SELECT 1 FROM mfg_order_operations n WHERE n.order_id = o.id AND n.seq > op.seq) AS "isLast",
                coalesce((SELECT json_agg(json_build_object('id', t.id, 'userId', t.user_id, 'name', trim(concat_ws(' ', cu.first_name, cu.last_name)),
                                                            'kind', t.kind, 'startedAt', t.started_at) ORDER BY t.started_at)
                            FROM mfg_time_logs t JOIN core_users cu ON cu.id = t.user_id
                           WHERE t.operation_id = op.id AND t.ended_at IS NULL), '[]'::json) AS "activeLogs",
                (SELECT count(*) FROM mfg_quality_checks q WHERE q.operation_id = op.id AND q.status = 'pending')::int AS "pendingChecks"
           FROM mfg_order_operations op
           JOIN mfg_production_orders o ON o.id = op.order_id
           JOIN scm_items i ON i.id = o.item_id
           LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
          WHERE op.workspace_id = $1 AND op.status <> 'done' AND o.status IN ('released','in_progress')
            AND ($2::uuid IS NULL OR op.work_center_id = $2)
          ORDER BY op.scheduled_start NULLS LAST,
                   CASE o.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                   o.due_date NULLS LAST, o.number, op.seq
          LIMIT 300`,
        [workspaceId, query.workCenterId ?? null],
      );
      const mine = await tx.query(
        `SELECT t.id, t.kind, t.started_at AS "startedAt", t.operation_id AS "operationId", op.name AS "operationName",
                o.number AS "orderNumber", w.code AS "workCenterCode"
           FROM mfg_time_logs t JOIN mfg_order_operations op ON op.id = t.operation_id
           JOIN mfg_production_orders o ON o.id = t.order_id JOIN mfg_work_centers w ON w.id = t.work_center_id
          WHERE t.workspace_id = $1 AND t.user_id = $2 AND t.ended_at IS NULL ORDER BY t.started_at`,
        [workspaceId, scope.userId],
      );
      const reasons = await tx.query(
        `SELECT id, kind, code, name, category, is_planned AS "isPlanned" FROM mfg_reason_codes WHERE workspace_id = $1 AND is_active ORDER BY kind, code`,
        [workspaceId],
      );
      return { userId: scope.userId, centers, queue, mine, reasons, supervisor: this.access.can(scope, M.shopFloor, AccessLevel.UPDATE) };
    });
  }

  private async lockOperation(tx: SqlExecutor, workspaceId: string, operationId: string) {
    const rows = await tx.query<{ id: string; orderId: string; orderNumber: string; orderStatus: string; status: string; workCenterId: string; name: string }>(
      `SELECT op.id, op.order_id AS "orderId", o.number AS "orderNumber", o.status AS "orderStatus", op.status,
              op.work_center_id AS "workCenterId", op.name
         FROM mfg_order_operations op JOIN mfg_production_orders o ON o.id = op.order_id
        WHERE op.id = $1 AND op.workspace_id = $2 FOR UPDATE OF o, op`,
      [operationId, workspaceId],
    );
    const op = rows[0];
    if (!op) throw new NotFoundError('Operation', operationId);
    if (!['released', 'in_progress'].includes(op.orderStatus)) {
      throw new ConflictError('MFG_ORDER_STATE', `${op.orderNumber} is ${op.orderStatus.replace('_', ' ')}; only released orders can be worked`);
    }
    return op;
  }

  async start(actor: Actor, workspaceId: string, operationId: string, body: z.infer<typeof startBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      const op = await this.lockOperation(tx, workspaceId, operationId);
      if (op.status === 'done') throw new ConflictError('MFG_OPERATION_DONE', 'This operation is already finished');
      const down = await tx.query<{ name: string }>(
        `SELECT r.name FROM mfg_downtime d JOIN mfg_reason_codes r ON r.id = d.reason_id WHERE d.work_center_id = $1 AND d.ended_at IS NULL`,
        [op.workCenterId],
      );
      if (down[0]) throw new ConflictError('MFG_WORK_CENTER_DOWN', `This work center is stopped (${down[0].name}); end the downtime first`);
      const id = randomUUID();
      const inserted = await tx.query(
        `INSERT INTO mfg_time_logs (id, workspace_id, order_id, operation_id, work_center_id, user_id, employee_id, kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (operation_id, user_id) WHERE ended_at IS NULL DO NOTHING RETURNING id`,
        [id, workspaceId, op.orderId, op.id, op.workCenterId, scope.userId, scope.selfEmployeeId, body.kind],
      );
      if (!inserted.length) throw new ConflictError('MFG_TIMER_RUNNING', 'You already have a timer running on this operation');
      await tx.query(
        `UPDATE mfg_order_operations SET status = 'in_progress', started_at = coalesce(started_at, now()) WHERE id = $1`,
        [op.id],
      );
      await tx.query(
        `UPDATE mfg_production_orders SET status = 'in_progress', started_at = coalesce(started_at, now()), updated_at = now()
          WHERE id = $1 AND status = 'released'`,
        [op.orderId],
      );
      await mfgAudit(tx, scope, 'mfg_time_log', id, 'started', { operationId, kind: body.kind }, op.orderNumber);
      return { id, operationId, startedAt: new Date().toISOString() };
    });
  }

  /** Stops a timer: books its minutes and reported quantities on the operation, then re-costs the order. */
  async stop(actor: Actor, workspaceId: string, logId: string, body: z.infer<typeof stopBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      const rows = await tx.query<{ id: string; userId: string; operationId: string; endedAt: string | null }>(
        `SELECT id, user_id AS "userId", operation_id AS "operationId", ended_at AS "endedAt" FROM mfg_time_logs WHERE id = $1 AND workspace_id = $2`,
        [logId, workspaceId],
      );
      const log = rows[0];
      if (!log) throw new NotFoundError('Timer', logId);
      if (log.endedAt) throw new ConflictError('MFG_TIMER_STOPPED', 'This timer is already stopped');
      if (log.userId !== scope.userId && !this.access.can(scope, M.shopFloor, AccessLevel.UPDATE)) {
        throw new AuthorizationError('MFG_TIMER_OWNER', 'Only the operator who started this timer, or a supervisor, can stop it');
      }
      const op = await this.lockOperation(tx, workspaceId, log.operationId);
      if (body.scrapQty > 0 && !body.scrapReasonId) throw new ValidationError({ scrapReasonId: 'Pick a scrap reason' });
      if (body.scrapReasonId) {
        const ok = await tx.query(`SELECT 1 FROM mfg_reason_codes WHERE id = $1 AND workspace_id = $2 AND kind = 'scrap' AND is_active`, [body.scrapReasonId, workspaceId]);
        if (!ok.length) throw new ValidationError({ scrapReasonId: 'Unknown scrap reason' });
      }
      const closed = await this.closeLogs(tx, `id = $1 AND ended_at IS NULL`, [logId], body);
      if (body.finish) {
        await this.closeLogs(tx, `operation_id = $1 AND ended_at IS NULL`, [op.id], { goodQty: 0, scrapQty: 0, note: 'Closed when the operation was finished' });
        await tx.query(`UPDATE mfg_order_operations SET status = 'done', finished_at = coalesce(finished_at, now()) WHERE id = $1`, [op.id]);
      }
      await recostOrderOperations(tx, op.orderId);
      await mfgAudit(tx, scope, 'mfg_time_log', logId, body.finish ? 'finished' : 'stopped', { minutes: closed, goodQty: body.goodQty, scrapQty: body.scrapQty }, op.orderNumber);
      return { id: logId, minutes: closed, finished: body.finish };
    });
  }

  /** Closes matching open logs and rolls their minutes and quantities onto the operations; returns minutes booked. */
  private async closeLogs(tx: SqlExecutor, where: string, params: unknown[], body: { goodQty: number; scrapQty: number; scrapReasonId?: string | null | undefined; note?: string | null | undefined }) {
    const n = params.length;
    const closed = await tx.query<{ operationId: string; minutes: number }>(
      `UPDATE mfg_time_logs SET ended_at = now(), minutes = ${MINUTES_SINCE('started_at')},
              good_qty = $${n + 1}, scrap_qty = $${n + 2}, scrap_reason_id = $${n + 3}, note = coalesce($${n + 4}, note)
        WHERE ${where} RETURNING operation_id AS "operationId", minutes::float AS minutes`,
      [...params, qty(body.goodQty), qty(body.scrapQty), body.scrapReasonId ?? null, body.note ?? null],
    );
    const byOp = new Map<string, number>();
    for (const c of closed) byOp.set(c.operationId, (byOp.get(c.operationId) ?? 0) + c.minutes);
    for (const [operationId, minutes] of byOp) {
      await tx.query(
        `UPDATE mfg_order_operations SET actual_minutes = actual_minutes + $2, good_qty = good_qty + $3, scrap_qty = scrap_qty + $4 WHERE id = $1`,
        [operationId, minutes, qty(body.goodQty), qty(body.scrapQty)],
      );
    }
    return closed.reduce((s, c) => s + c.minutes, 0);
  }

  // ---- downtime

  async downtime(actor: Actor, workspaceId: string, query: z.infer<typeof downtimeQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.downtime);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['d.workspace_id = $1'];
      if (query.workCenterId) where.push(`d.work_center_id = ${p.add(query.workCenterId)}`);
      if (query.from) where.push(`d.started_at >= ${p.add(query.from)}::date`);
      if (query.to) where.push(`d.started_at < ${p.add(query.to)}::date + 1`);
      if (query.open === 'true') where.push('d.ended_at IS NULL');
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number; minutes: number }>(
        `SELECT count(*)::int AS total,
                coalesce(sum(CASE WHEN d.ended_at IS NULL THEN ${MINUTES_SINCE('d.started_at')} ELSE d.minutes END), 0)::float AS minutes
           FROM mfg_downtime d WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query(
        `SELECT d.id, d.work_center_id AS "workCenterId", w.code AS "workCenterCode", w.name AS "workCenterName",
                d.reason_id AS "reasonId", r.code AS "reasonCode", r.name AS "reasonName", r.category, r.is_planned AS "isPlanned",
                d.order_id AS "orderId", o.number AS "orderNumber", d.started_at AS "startedAt", d.ended_at AS "endedAt",
                (CASE WHEN d.ended_at IS NULL THEN ${MINUTES_SINCE('d.started_at')} ELSE d.minutes END)::float AS minutes,
                d.note, trim(concat_ws(' ', u.first_name, u.last_name)) AS "reportedByName"
           FROM mfg_downtime d
           JOIN mfg_work_centers w ON w.id = d.work_center_id
           JOIN mfg_reason_codes r ON r.id = d.reason_id
           LEFT JOIN mfg_production_orders o ON o.id = d.order_id
           LEFT JOIN core_users u ON u.id = d.reported_by
          WHERE ${clause}
          ORDER BY (d.ended_at IS NULL) DESC, d.started_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { ...paged(items, count?.total ?? 0, page), totalMinutes: count?.minutes ?? 0 };
    });
  }

  /**
   * Opens a stop on a work center (closing its running timers so stopped time is not booked as run time),
   * or records a past stop when both ends are given.
   */
  async startDowntime(actor: Actor, workspaceId: string, body: z.infer<typeof downtimeStartBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      await this.ensureReasons(tx, workspaceId);
      const wc = await tx.query<{ code: string }>(`SELECT code FROM mfg_work_centers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [body.workCenterId, workspaceId]);
      if (!wc[0]) throw new ValidationError({ workCenterId: 'Unknown work center' });
      const reason = await tx.query(`SELECT 1 FROM mfg_reason_codes WHERE id = $1 AND workspace_id = $2 AND kind = 'downtime' AND is_active`, [body.reasonId, workspaceId]);
      if (!reason.length) throw new ValidationError({ reasonId: 'Pick a downtime reason' });
      if (body.orderId) {
        const order = await tx.query(`SELECT 1 FROM mfg_production_orders WHERE id = $1 AND workspace_id = $2`, [body.orderId, workspaceId]);
        if (!order.length) throw new ValidationError({ orderId: 'Unknown production order' });
      }
      const past = Boolean(body.startedAt && body.endedAt);
      if (body.endedAt && !body.startedAt) throw new ValidationError({ startedAt: 'Give when the stop started' });
      if (past && body.endedAt! <= body.startedAt!) throw new ValidationError({ endedAt: 'The stop must end after it starts' });
      if (body.startedAt && new Date(body.startedAt).getTime() > Date.now() + 60_000) throw new ValidationError({ startedAt: 'A stop cannot start in the future' });
      const id = randomUUID();
      if (past) {
        await tx.query(
          `INSERT INTO mfg_downtime (id, workspace_id, work_center_id, order_id, reason_id, started_at, ended_at, minutes, note, reported_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7, round((extract(epoch FROM ($7::timestamptz - $6::timestamptz)) / 60)::numeric, 2), $8, $9)`,
          [id, workspaceId, body.workCenterId, body.orderId ?? null, body.reasonId, body.startedAt, body.endedAt, body.note ?? null, scope.userId],
        );
      } else {
        const open = await tx.query(`SELECT 1 FROM mfg_downtime WHERE work_center_id = $1 AND ended_at IS NULL`, [body.workCenterId]);
        if (open.length) throw new ConflictError('MFG_DOWNTIME_OPEN', `${wc[0].code} is already stopped`);
        await tx.query(
          `INSERT INTO mfg_downtime (id, workspace_id, work_center_id, order_id, reason_id, started_at, note, reported_by)
           VALUES ($1,$2,$3,$4,$5, coalesce($6::timestamptz, now()), $7, $8)`,
          [id, workspaceId, body.workCenterId, body.orderId ?? null, body.reasonId, body.startedAt ?? null, body.note ?? null, scope.userId],
        );
        const running = await tx.query<{ orderId: string }>(
          `SELECT DISTINCT order_id AS "orderId" FROM mfg_time_logs WHERE work_center_id = $1 AND ended_at IS NULL`,
          [body.workCenterId],
        );
        await this.closeLogs(tx, `work_center_id = $1 AND ended_at IS NULL`, [body.workCenterId], { goodQty: 0, scrapQty: 0, note: 'Stopped by downtime' });
        for (const r of running) await recostOrderOperations(tx, r.orderId);
      }
      await mfgAudit(tx, scope, 'mfg_downtime', id, past ? 'recorded' : 'started', { workCenterId: body.workCenterId, reasonId: body.reasonId }, wc[0].code);
      return { id };
    });
  }

  async endDowntime(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof downtimeEndBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.shopFloor);
      const rows = await tx.query<{ minutes: number }>(
        `UPDATE mfg_downtime SET ended_at = now(), minutes = ${MINUTES_SINCE('started_at')}, note = coalesce($3, note)
          WHERE id = $1 AND workspace_id = $2 AND ended_at IS NULL RETURNING minutes::float AS minutes`,
        [id, workspaceId, body.note ?? null],
      );
      if (!rows[0]) throw new ConflictError('MFG_DOWNTIME_STATE', 'This stop is already closed or does not exist');
      await mfgAudit(tx, scope, 'mfg_downtime', id, 'ended', { minutes: rows[0].minutes });
      return { id, minutes: rows[0].minutes };
    });
  }

  /** Time logs of one order, for the order sheet. */
  async orderLogs(tx: SqlExecutor, scope: SupplyScope, orderId: string) {
    return tx.query(
      `SELECT t.id, t.operation_id AS "operationId", op.seq, op.name AS "operationName", t.kind, t.started_at AS "startedAt", t.ended_at AS "endedAt",
              (CASE WHEN t.ended_at IS NULL THEN ${MINUTES_SINCE('t.started_at')} ELSE t.minutes END)::float AS minutes,
              t.good_qty::float AS "goodQty", t.scrap_qty::float AS "scrapQty", r.name AS "scrapReason", t.note,
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "operatorName"
         FROM mfg_time_logs t JOIN mfg_order_operations op ON op.id = t.operation_id
         JOIN core_users u ON u.id = t.user_id LEFT JOIN mfg_reason_codes r ON r.id = t.scrap_reason_id
        WHERE t.order_id = $1 AND t.workspace_id = $2 ORDER BY t.started_at DESC LIMIT 200`,
      [orderId, scope.workspaceId],
    );
  }

  async logsForOrder(actor: Actor, workspaceId: string, orderId: string) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.orders);
      return this.orderLogs(tx, scope, orderId);
    });
  }
}
