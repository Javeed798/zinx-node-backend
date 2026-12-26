import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess } from '../../supply/access.js';
import type { Actor } from '../../types/actor.js';
import { addDays, localDate, safeZone, WorkCalendar } from '../calendar.js';
import { ISO_DATE, MFG_SLUGS as M, mfgAudit, mfgScope } from '../common.js';

export const scheduleQuery = z.object({
  from: z.string().regex(ISO_DATE).optional(),
  days: z.coerce.number().int().min(1).max(60).default(14),
  workCenterId: z.string().uuid().optional(),
});
export const scheduleRunBody = z.object({
  /** Earliest start; defaults to now. */
  from: z.string().datetime().nullable().optional(),
  includeDrafts: z.boolean().default(false),
  /** Keep operations already in progress where they are and only reflow what has not started. */
  keepStarted: z.boolean().default(true),
});
export const moveBody = z.object({ scheduledStart: z.string().datetime() });

type Center = { id: string; code: string; name: string; kind: string; hoursPerDay: number; workingDays: number[]; shiftStart: string };
type OpRow = {
  id: string;
  orderId: string;
  orderNumber: string;
  seq: number;
  name: string;
  workCenterId: string;
  status: string;
  orderStatus: string;
  priority: string;
  dueDate: string | null;
  plannedStart: string | null;
  remaining: number;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  itemSku: string;
  itemName: string;
  quantity: number;
};

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
const MINUTE = 60_000;

/** Finite-capacity scheduling of routing operations over work-center shift calendars. */
export class SchedulingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private async timeZone(tx: SqlExecutor, workspaceId: string) {
    const [row] = await tx.query<{ tz: string | null }>(`SELECT timezone AS tz FROM core_workspaces WHERE id = $1`, [workspaceId]);
    return safeZone(row?.tz);
  }

  private async centers(tx: SqlExecutor, workspaceId: string, onlyId?: string): Promise<Center[]> {
    return tx.query<Center>(
      `SELECT id, code, name, kind, hours_per_day::float AS "hoursPerDay", working_days::int[] AS "workingDays", shift_start::text AS "shiftStart"
         FROM mfg_work_centers WHERE workspace_id = $1 AND is_active AND ($2::uuid IS NULL OR id = $2) ORDER BY code`,
      [workspaceId, onlyId ?? null],
    );
  }

  private async openOperations(tx: SqlExecutor, workspaceId: string, includeDrafts: boolean, lock = false): Promise<OpRow[]> {
    return tx.query<OpRow>(
      `SELECT op.id, op.order_id AS "orderId", o.number AS "orderNumber", op.seq, op.name, op.work_center_id AS "workCenterId",
              op.status, o.status AS "orderStatus", o.priority, o.due_date::text AS "dueDate", o.planned_start::text AS "plannedStart",
              greatest(op.planned_minutes - op.actual_minutes, 0)::float AS remaining,
              op.scheduled_start AS "scheduledStart", op.scheduled_end AS "scheduledEnd",
              i.sku AS "itemSku", i.name AS "itemName", o.quantity::float AS quantity
         FROM mfg_order_operations op
         JOIN mfg_production_orders o ON o.id = op.order_id
         JOIN scm_items i ON i.id = o.item_id
        WHERE op.workspace_id = $1 AND op.status <> 'done'
          AND o.status = ANY($2::text[])
        ORDER BY o.id, op.seq
        ${lock ? 'FOR UPDATE OF op' : ''}`,
      [workspaceId, includeDrafts ? ['draft', 'released', 'in_progress'] : ['released', 'in_progress']],
    );
  }

  /**
   * Serial schedule generation: orders by priority, due date, then number; each operation starts
   * after its predecessor and when its work center is next free, consuming only shift time.
   */
  async run(actor: Actor, workspaceId: string, body: z.infer<typeof scheduleRunBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.schedule);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('mfg-schedule:' || $1::text))`, [workspaceId]);
      const tz = await this.timeZone(tx, workspaceId);
      const centers = await this.centers(tx, workspaceId);
      const calendars = new Map(centers.map((c) => [c.id, new WorkCalendar(tz, c.workingDays, c.shiftStart, c.hoursPerDay)]));
      const ops = await this.openOperations(tx, workspaceId, body.includeDrafts, true);
      const from = body.from ? new Date(body.from).getTime() : Date.now();

      const byOrder = new Map<string, OpRow[]>();
      for (const op of ops) {
        const list = byOrder.get(op.orderId);
        if (list) list.push(op);
        else byOrder.set(op.orderId, [op]);
      }
      const orders = [...byOrder.values()].sort((a, b) => {
        const x = a[0]!;
        const y = b[0]!;
        return (PRIORITY_RANK[x.priority] ?? 2) - (PRIORITY_RANK[y.priority] ?? 2)
          || (x.dueDate ?? '9999').localeCompare(y.dueDate ?? '9999')
          || x.orderNumber.localeCompare(y.orderNumber);
      });

      const free = new Map<string, number>(centers.map((c) => [c.id, from]));
      const pinned = body.keepStarted ? ops.filter((o) => o.status === 'in_progress' && o.scheduledEnd) : [];
      for (const p of pinned) free.set(p.workCenterId, Math.max(free.get(p.workCenterId) ?? from, new Date(p.scheduledEnd!).getTime()));

      const updates: { id: string; start: Date; end: Date }[] = [];
      const late: { orderId: string; orderNumber: string; dueDate: string; finish: string }[] = [];
      let unschedulable = 0;
      for (const list of orders) {
        const head = list[0]!;
        let ready = Math.max(from, head.plannedStart ? new Date(`${head.plannedStart}T00:00:00Z`).getTime() : from);
        let finish = ready;
        for (const op of list) {
          const cal = calendars.get(op.workCenterId);
          if (!cal) {
            unschedulable++;
            continue;
          }
          if (body.keepStarted && op.status === 'in_progress' && op.scheduledEnd) {
            ready = Math.max(ready, new Date(op.scheduledEnd).getTime());
            finish = ready;
            continue;
          }
          const slot = cal.allocate(Math.max(ready, free.get(op.workCenterId) ?? from), op.remaining);
          free.set(op.workCenterId, slot.end);
          updates.push({ id: op.id, start: new Date(slot.start), end: new Date(slot.end) });
          ready = slot.end;
          finish = slot.end;
        }
        if (head.dueDate && localDate(finish, tz) > head.dueDate) {
          late.push({ orderId: head.orderId, orderNumber: head.orderNumber, dueDate: head.dueDate, finish: new Date(finish).toISOString() });
        }
      }
      if (updates.length) {
        await tx.query(
          `UPDATE mfg_order_operations op SET scheduled_start = u.s, scheduled_end = u.e
             FROM unnest($1::uuid[], $2::timestamptz[], $3::timestamptz[]) AS u(id, s, e) WHERE op.id = u.id`,
          [updates.map((u) => u.id), updates.map((u) => u.start.toISOString()), updates.map((u) => u.end.toISOString())],
        );
      }
      await mfgAudit(tx, scope, 'mfg_schedule', workspaceId, 'scheduled', { operations: updates.length, late: late.length, from: new Date(from).toISOString() });
      return { scheduled: updates.length, orders: orders.length, late, unschedulable, from: new Date(from).toISOString() };
    });
  }

  /** Moves one operation; its finish follows the work-center calendar. Precedence and overlaps are reported, not blocked. */
  async move(actor: Actor, workspaceId: string, operationId: string, body: z.infer<typeof moveBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.schedule);
      const rows = await tx.query<{ workCenterId: string; remaining: number; status: string; orderStatus: string; orderNumber: string }>(
        `SELECT op.work_center_id AS "workCenterId", greatest(op.planned_minutes - op.actual_minutes, 0)::float AS remaining, op.status,
                o.status AS "orderStatus", o.number AS "orderNumber"
           FROM mfg_order_operations op JOIN mfg_production_orders o ON o.id = op.order_id
          WHERE op.id = $1 AND op.workspace_id = $2 FOR UPDATE OF op`,
        [operationId, workspaceId],
      );
      const op = rows[0];
      if (!op) throw new NotFoundError('Operation', operationId);
      if (op.status === 'done' || !['draft', 'released', 'in_progress'].includes(op.orderStatus)) {
        throw new ConflictError('MFG_SCHEDULE_LOCKED', 'Only open operations of open orders can be rescheduled');
      }
      const start = new Date(body.scheduledStart).getTime();
      if (!Number.isFinite(start)) throw new ValidationError({ scheduledStart: 'Invalid start' });
      const tz = await this.timeZone(tx, workspaceId);
      const [center] = await this.centers(tx, workspaceId, op.workCenterId);
      if (!center) throw new ConflictError('MFG_WORK_CENTER_INACTIVE', 'The work center is inactive');
      const slot = new WorkCalendar(tz, center.workingDays, center.shiftStart, center.hoursPerDay).allocate(start, op.remaining);
      await tx.query(`UPDATE mfg_order_operations SET scheduled_start = $2, scheduled_end = $3 WHERE id = $1`, [operationId, new Date(slot.start), new Date(slot.end)]);
      await mfgAudit(tx, scope, 'mfg_schedule', operationId, 'moved', { start: new Date(slot.start).toISOString() }, op.orderNumber);
      return { id: operationId, scheduledStart: new Date(slot.start).toISOString(), scheduledEnd: new Date(slot.end).toISOString() };
    });
  }

  async clear(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.schedule);
      const rows = await tx.query(
        `UPDATE mfg_order_operations op SET scheduled_start = NULL, scheduled_end = NULL
           FROM mfg_production_orders o WHERE o.id = op.order_id AND op.workspace_id = $1 AND op.status = 'pending' AND op.scheduled_start IS NOT NULL
         RETURNING op.id`,
        [workspaceId],
      );
      await mfgAudit(tx, scope, 'mfg_schedule', workspaceId, 'cleared', { operations: rows.length });
      return { cleared: rows.length };
    });
  }

  /** Gantt data: scheduled bars in the window, conflicts, and the unscheduled backlog. */
  async schedule(actor: Actor, workspaceId: string, query: z.infer<typeof scheduleQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.schedule);
      const tz = await this.timeZone(tx, workspaceId);
      const fromDate = query.from ?? localDate(Date.now(), tz);
      const toDate = addDays(fromDate, query.days);
      const centers = await this.centers(tx, workspaceId, query.workCenterId);
      const calendars = new Map(centers.map((c) => [c.id, new WorkCalendar(tz, c.workingDays, c.shiftStart, c.hoursPerDay)]));
      const ops = (await this.openOperations(tx, workspaceId, true)).filter((o) => !query.workCenterId || o.workCenterId === query.workCenterId);
      const windowStart = calendars.size ? Math.min(...[...calendars.values()].map((c) => c.window(fromDate)?.start ?? Date.parse(`${fromDate}T00:00:00Z`))) : Date.parse(`${fromDate}T00:00:00Z`);
      const windowEnd = Date.parse(`${toDate}T23:59:59Z`);

      const scheduled = ops.filter((o) => o.scheduledStart && o.scheduledEnd);
      const endOf = new Map(scheduled.map((o) => [o.id, new Date(o.scheduledEnd!).getTime()]));
      const prevByOrder = new Map<string, OpRow>();
      const bars = [];
      for (const op of ops) {
        if (!op.scheduledStart || !op.scheduledEnd) {
          prevByOrder.set(op.orderId, op);
          continue;
        }
        const start = new Date(op.scheduledStart).getTime();
        const end = new Date(op.scheduledEnd).getTime();
        const prev = prevByOrder.get(op.orderId);
        const prevEnd = prev ? endOf.get(prev.id) : undefined;
        prevByOrder.set(op.orderId, op);
        if (end < windowStart || start > windowEnd) continue;
        const overlap = scheduled.some((o) => o.id !== op.id && o.workCenterId === op.workCenterId && new Date(o.scheduledStart!).getTime() < end && new Date(o.scheduledEnd!).getTime() > start);
        bars.push({
          ...op,
          late: Boolean(op.dueDate && localDate(end, tz) > op.dueDate),
          conflict: overlap ? 'overlap' : prevEnd !== undefined && start < prevEnd - MINUTE ? 'precedence' : null,
        });
      }
      const unscheduled = ops.filter((o) => !o.scheduledStart && o.orderStatus !== 'draft');
      return { timeZone: tz, from: fromDate, to: toDate, centers, bars, unscheduled, draftOperations: ops.filter((o) => o.orderStatus === 'draft' && !o.scheduledStart).length };
    });
  }

  /** Daily load vs shift capacity per work center; unscheduled work is shown as backlog. */
  async capacity(actor: Actor, workspaceId: string, query: z.infer<typeof scheduleQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.capacity);
      const tz = await this.timeZone(tx, workspaceId);
      const fromDate = query.from ?? localDate(Date.now(), tz);
      const days = Array.from({ length: query.days }, (_, i) => addDays(fromDate, i));
      const centers = await this.centers(tx, workspaceId, query.workCenterId);
      const ops = await this.openOperations(tx, workspaceId, false);
      const downtime = await tx.query<{ workCenterId: string; startedAt: string; endedAt: string | null }>(
        `SELECT d.work_center_id AS "workCenterId", d.started_at AS "startedAt", coalesce(d.ended_at, now()) AS "endedAt"
           FROM mfg_downtime d JOIN mfg_reason_codes r ON r.id = d.reason_id
          WHERE d.workspace_id = $1 AND coalesce(d.ended_at, now()) >= $2::date AND d.started_at < $3::date + 1`,
        [workspaceId, fromDate, days[days.length - 1]],
      );
      const rows = centers.map((c) => {
        const cal = new WorkCalendar(tz, c.workingDays, c.shiftStart, c.hoursPerDay);
        const mine = ops.filter((o) => o.workCenterId === c.id);
        const stops = downtime.filter((d) => d.workCenterId === c.id);
        const perDay = days.map((date) => {
          const capacity = cal.capacityMinutes(date);
          let load = 0;
          for (const o of mine) {
            if (!o.scheduledStart || !o.scheduledEnd) continue;
            load += cal.overlapMinutes(date, new Date(o.scheduledStart).getTime(), new Date(o.scheduledEnd).getTime());
          }
          const lost = stops.reduce((s, d) => s + cal.overlapMinutes(date, new Date(d.startedAt).getTime(), new Date(d.endedAt!).getTime()), 0);
          const available = Math.max(0, capacity - lost);
          return { date, capacity, downtime: Math.round(lost), load: Math.round(load), pct: available > 0 ? Math.round((load / available) * 100) : load > 0 ? 999 : 0 };
        });
        const backlog = mine.filter((o) => !o.scheduledStart).reduce((s, o) => s + o.remaining, 0);
        const totalCapacity = perDay.reduce((s, d) => s + d.capacity - d.downtime, 0);
        const totalLoad = perDay.reduce((s, d) => s + d.load, 0);
        return {
          ...c,
          days: perDay,
          backlogMinutes: Math.round(backlog),
          openMinutes: Math.round(mine.reduce((s, o) => s + o.remaining, 0)),
          utilizationPct: totalCapacity > 0 ? Math.round((totalLoad / totalCapacity) * 100) : 0,
          overloadedDays: perDay.filter((d) => d.pct > 100).length,
        };
      });
      return { timeZone: tz, days, centers: rows };
    });
  }
}
