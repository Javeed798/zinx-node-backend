import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { loadSettings, type SupplyScope } from '../access.js';
import { audit, money, nextNumber, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { OUTBOUND_TYPES } from './stock-insight.service.js';

const S = SUPPLY_SLUGS;

const programFields = {
  isActive: z.boolean(),
  aDays: z.number().int().min(1).max(365),
  bDays: z.number().int().min(1).max(730),
  cDays: z.number().int().min(1).max(1095),
  aShare: z.number().gt(0).lt(100),
  bShare: z.number().min(0).lt(100),
  maxLines: z.number().int().min(1).max(2000),
  blind: z.boolean(),
  tolerancePct: z.number().min(0).max(100),
};
export const programBody = z.object({
  warehouseId: z.string().uuid(),
  isActive: programFields.isActive.default(true),
  aDays: programFields.aDays.default(30),
  bDays: programFields.bDays.default(90),
  cDays: programFields.cDays.default(180),
  aShare: programFields.aShare.default(80),
  bShare: programFields.bShare.default(15),
  maxLines: programFields.maxLines.default(50),
  blind: programFields.blind.default(true),
  tolerancePct: programFields.tolerancePct.default(0),
});
export const programPatch = z.object(programFields).partial();
export const dueQuery = z.object({ abc: z.enum(['A', 'B', 'C']).optional(), dueOnly: z.enum(['true', 'false']).default('true') });
export const accuracyQuery = z.object({ days: z.coerce.number().int().min(7).max(730).default(90) });

type Program = {
  id: string;
  organizationId: string;
  workspaceId: string;
  warehouseId: string;
  warehouseCode: string;
  isActive: boolean;
  aDays: number;
  bDays: number;
  cDays: number;
  aShare: number;
  bShare: number;
  maxLines: number;
  blind: boolean;
  tolerancePct: number;
  lastRunAt: string | null;
  createdBy: string | null;
};

type DueRow = {
  itemId: string;
  sku: string;
  name: string;
  onHand: number;
  usageValue: number;
  lastCountedAt: string | null;
  abc: 'A' | 'B' | 'C';
  intervalDays: number;
  nextDue: string;
  overdueDays: number;
  due: boolean;
  openCount: string | null;
};

const PROGRAM_COLS = `p.id, p.organization_id AS "organizationId", p.workspace_id AS "workspaceId", p.warehouse_id AS "warehouseId", w.code AS "warehouseCode",
  w.name AS "warehouseName", p.is_active AS "isActive", p.a_days AS "aDays", p.b_days AS "bDays", p.c_days AS "cDays",
  p.a_share::float AS "aShare", p.b_share::float AS "bShare", p.max_lines AS "maxLines", p.blind, p.tolerance_pct::float AS "tolerancePct",
  p.last_run_at AS "lastRunAt", p.created_by AS "createdBy"`;

/**
 * ABC cycle counting. Items are classed per warehouse by the last year's consumption value
 * (A = top `aShare`% of value, B = next `bShare`%, C = the rest) and fall due when their last
 * posted count is older than their class interval. Each run opens one blind count of the
 * most overdue lines; posting it goes through the normal count → adjustment path.
 */
export class CycleCountService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.cycleCounting);
    this.ctx.access.requireAny(scope, [S.cycleCounting, S.counts]);
    return scope;
  }

  private async program(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<Program> {
    const rows = await tx.query<Program>(
      `SELECT ${PROGRAM_COLS} FROM scm_cycle_programs p JOIN scm_warehouses w ON w.id = p.warehouse_id
        WHERE p.id = $1 AND p.workspace_id = $2 ${lock ? 'FOR UPDATE OF p' : ''}`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Cycle count program', id);
    return rows[0];
  }

  async list(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const programs = await tx.query<Program>(
        `SELECT ${PROGRAM_COLS} FROM scm_cycle_programs p JOIN scm_warehouses w ON w.id = p.warehouse_id WHERE p.workspace_id = $1 ORDER BY w.code`,
        [workspaceId],
      );
      const out = [];
      for (const p of programs) {
        const due = await this.dueRows(tx, p);
        const [open] = await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM scm_stock_counts WHERE program_id = $1 AND status IN ('draft','in_progress','submitted')`,
          [p.id],
        );
        const accuracy = await this.accuracyFor(tx, p, 90);
        out.push({
          ...p,
          items: due.length,
          dueNow: due.filter((d) => d.due).length,
          byClass: { A: due.filter((d) => d.abc === 'A').length, B: due.filter((d) => d.abc === 'B').length, C: due.filter((d) => d.abc === 'C').length },
          openCounts: open?.n ?? 0,
          accuracyPct: accuracy.summary.accuracyPct,
        });
      }
      const warehouses = await tx.query(
        `SELECT w.id, w.code, w.name FROM scm_warehouses w WHERE w.workspace_id = $1 AND w.deleted_at IS NULL AND w.status <> 'inactive'
            AND NOT EXISTS (SELECT 1 FROM scm_cycle_programs p WHERE p.warehouse_id = w.id) ORDER BY w.code`,
        [workspaceId],
      );
      return { items: out, availableWarehouses: warehouses };
    });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof programBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.cycleCounting, AccessLevel.WRITE);
      this.validate(body);
      const [wh] = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.warehouseId, workspaceId]);
      if (!wh) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
      const [dup] = await tx.query(`SELECT 1 AS x FROM scm_cycle_programs WHERE warehouse_id = $1`, [body.warehouseId]);
      if (dup) throw new ConflictError('CYCLE_PROGRAM_EXISTS', 'This warehouse already has a cycle count program');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_cycle_programs (id, organization_id, workspace_id, warehouse_id, is_active, a_days, b_days, c_days, a_share, b_share, max_lines, blind, tolerance_pct, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, scope.organizationId, workspaceId, body.warehouseId, body.isActive, body.aDays, body.bDays, body.cDays, body.aShare, body.bShare,
          body.maxLines, body.blind, body.tolerancePct, scope.userId],
      );
      await auditOf(tx, scope, 'cycle_program', id, 'created', body);
      return this.program(tx, workspaceId, id);
    });
  }

  private validate(p: { aDays?: number; bDays?: number; cDays?: number; aShare?: number; bShare?: number }) {
    if (p.aDays !== undefined && p.bDays !== undefined && p.aDays > p.bDays) throw new ValidationError({ bDays: 'B items cannot be counted more often than A items' });
    if (p.bDays !== undefined && p.cDays !== undefined && p.bDays > p.cDays) throw new ValidationError({ cDays: 'C items cannot be counted more often than B items' });
    if (p.aShare !== undefined && p.bShare !== undefined && p.aShare + p.bShare >= 100) throw new ValidationError({ bShare: 'A and B shares must leave room for C items' });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof programPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.cycleCounting, AccessLevel.UPDATE);
      const current = await this.program(tx, workspaceId, id, true);
      this.validate({ ...current, ...body });
      const cols: Record<string, unknown> = {
        is_active: body.isActive, a_days: body.aDays, b_days: body.bDays, c_days: body.cDays, a_share: body.aShare, b_share: body.bShare,
        max_lines: body.maxLines, blind: body.blind, tolerance_pct: body.tolerancePct,
      };
      const entries = Object.entries(cols).filter(([, v]) => v !== undefined);
      if (entries.length) {
        await tx.query(
          `UPDATE scm_cycle_programs SET ${entries.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
          [id, ...entries.map(([, v]) => v)],
        );
      }
      await auditOf(tx, scope, 'cycle_program', id, 'updated', body);
      return this.program(tx, workspaceId, id);
    });
  }

  /** ABC class, last posted count and next due date for every stocked item in the program's warehouse. */
  private async dueRows(tx: SqlExecutor, p: Program): Promise<DueRow[]> {
    const rows = await tx.query<Omit<DueRow, 'abc' | 'intervalDays' | 'nextDue' | 'overdueDays' | 'due'>>(
      `WITH stocked AS (
         SELECT b.item_id, sum(b.on_hand)::float AS on_hand FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id
          WHERE b.warehouse_id = $1 AND i.deleted_at IS NULL AND i.item_type <> 'service' GROUP BY b.item_id
         HAVING sum(b.on_hand) <> 0 OR sum(b.reserved) <> 0),
       usage AS (
         SELECT l.item_id, (-sum(l.total_value))::float AS value FROM scm_stock_ledger l
          WHERE l.warehouse_id = $1 AND l.bucket = 'on_hand' AND l.quantity < 0 AND l.movement_type = ANY($2::text[])
            AND l.occurred_at > now() - interval '365 days' GROUP BY l.item_id),
       counted AS (
         SELECT x.item_id, max(c.posted_at) AS at FROM scm_stock_count_lines x JOIN scm_stock_counts c ON c.id = x.count_id
          WHERE c.warehouse_id = $1 AND c.status = 'posted' AND x.counted_qty IS NOT NULL GROUP BY x.item_id),
       open AS (
         SELECT DISTINCT ON (x.item_id) x.item_id, c.number FROM scm_stock_count_lines x JOIN scm_stock_counts c ON c.id = x.count_id
          WHERE c.warehouse_id = $1 AND c.status IN ('draft','in_progress','submitted') ORDER BY x.item_id, c.created_at DESC)
       SELECT s.item_id AS "itemId", i.sku, i.name, s.on_hand AS "onHand", coalesce(u.value, 0)::float AS "usageValue",
              k.at AS "lastCountedAt", o.number AS "openCount"
         FROM stocked s JOIN scm_items i ON i.id = s.item_id LEFT JOIN usage u ON u.item_id = s.item_id
         LEFT JOIN counted k ON k.item_id = s.item_id LEFT JOIN open o ON o.item_id = s.item_id
        ORDER BY coalesce(u.value, 0) DESC, i.sku`,
      [p.warehouseId, OUTBOUND_TYPES],
    );
    const total = rows.reduce((s, r) => s + Math.max(0, r.usageValue), 0);
    let running = 0;
    const today = Date.now();
    return rows.map((r) => {
      const before = total > 0 ? (running / total) * 100 : 100;
      running += Math.max(0, r.usageValue);
      const abc: DueRow['abc'] = r.usageValue > 0 && before < p.aShare ? 'A' : r.usageValue > 0 && before < p.aShare + p.bShare ? 'B' : 'C';
      const intervalDays = abc === 'A' ? p.aDays : abc === 'B' ? p.bDays : p.cDays;
      const last = r.lastCountedAt ? new Date(r.lastCountedAt).getTime() : null;
      const dueAt = last === null ? today : last + intervalDays * 86_400_000;
      return {
        ...r, onHand: qty(r.onHand), usageValue: money(r.usageValue), abc, intervalDays,
        nextDue: new Date(dueAt).toISOString().slice(0, 10),
        overdueDays: Math.max(0, Math.floor((today - dueAt) / 86_400_000)),
        due: dueAt <= today,
      };
    });
  }

  async due(actor: Actor, workspaceId: string, id: string, query: z.infer<typeof dueQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const p = await this.program(tx, workspaceId, id);
      const cost = this.ctx.access.canSeeCost(scope);
      let rows = await this.dueRows(tx, p);
      const byClass = { A: 0, B: 0, C: 0 };
      for (const r of rows) byClass[r.abc] += 1;
      if (query.abc) rows = rows.filter((r) => r.abc === query.abc);
      if (query.dueOnly === 'true') rows = rows.filter((r) => r.due);
      rows.sort((a, b) => (a.abc === b.abc ? b.overdueDays - a.overdueDays : a.abc.localeCompare(b.abc)));
      return { program: p, byClass, items: rows.map((r) => (cost ? r : { ...r, usageValue: null })) };
    });
  }

  /** Opens the next count for a program: the most overdue lines (A first) not already in an open count. */
  async run(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.cycleCounting, AccessLevel.WRITE);
      const p = await this.program(tx, workspaceId, id, true);
      return this.runTx(tx, p, scope.userId, scope);
    });
  }

  private async runTx(tx: SqlExecutor, p: Program, userId: string, scope: SupplyScope | null) {
    const due = (await this.dueRows(tx, p)).filter((r) => r.due && !r.openCount);
    due.sort((a, b) => (a.abc === b.abc ? b.overdueDays - a.overdueDays : a.abc.localeCompare(b.abc)));
    const pick = due.slice(0, p.maxLines);
    if (!pick.length) return { created: false, reason: 'Nothing is due for counting', countId: null, number: null, lines: 0 };
    const settings = scope?.settings ?? (await loadSettings(tx, p.workspaceId));
    const countId = randomUUID();
    const number = await nextNumber(tx, p.organizationId, 'count', settings.prefixes);
    await tx.query(
      `INSERT INTO scm_stock_counts (id, organization_id, workspace_id, number, warehouse_id, kind, blind, status, scheduled_for, notes, created_by, program_id, started_at)
       VALUES ($1,$2,$3,$4,$5,'cycle',$6,'in_progress',current_date,$7,$8,$9,now())`,
      [countId, p.organizationId, p.workspaceId, number, p.warehouseId, p.blind,
        `ABC cycle count: ${pick.filter((r) => r.abc === 'A').length} A, ${pick.filter((r) => r.abc === 'B').length} B, ${pick.filter((r) => r.abc === 'C').length} C`,
        userId, p.id],
    );
    const inserted = await tx.query(
      `INSERT INTO scm_stock_count_lines (id, count_id, item_id, location_id, batch_id, system_qty, unit_cost)
       SELECT gen_random_uuid(), $1, b.item_id, b.location_id, b.batch_id, b.on_hand, i.average_cost
         FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id
        WHERE b.warehouse_id = $2 AND b.item_id = ANY($3::uuid[]) AND (b.on_hand <> 0 OR b.reserved <> 0)
       RETURNING id`,
      [countId, p.warehouseId, pick.map((r) => r.itemId)],
    );
    await tx.query(`UPDATE scm_cycle_programs SET last_run_at = now(), updated_at = now() WHERE id = $1`, [p.id]);
    const data = { programId: p.id, items: pick.length, lines: inserted.length };
    if (scope) await auditOf(tx, scope, 'stock_count', countId, 'cycle_created', data, number);
    else await audit(tx, { organizationId: p.organizationId, workspaceId: p.workspaceId, actor: { type: 'system', id: null }, entity: 'stock_count', entityId: countId, entityRef: number, action: 'cycle_created', data });
    const counters = await holdersOf(tx, p.workspaceId, S.counts, AccessLevel.WRITE);
    await this.ctx.notifier.notifyMany(tx, counters, {
      workspaceId: p.workspaceId, kind: 'supply.count.cycle', title: `Cycle count ${number} is ready in ${p.warehouseCode}`,
      body: `${inserted.length} line(s) to count.`, actionUrl: pageLink(p.organizationId, p.workspaceId, `counts?open=${countId}`),
      metadata: { countId, programId: p.id }, actorId: scope?.userId ?? null,
    });
    return { created: true, reason: null, countId, number, lines: inserted.length };
  }

  /** Automation: one count per active program when nothing from it is still open. */
  async scheduledTick(workspaceId: string): Promise<{ created: number }> {
    const programs = await this.ctx.sql.read((tx) =>
      tx.query<{ id: string }>(
        `SELECT p.id FROM scm_cycle_programs p WHERE p.workspace_id = $1 AND p.is_active AND p.created_by IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM scm_stock_counts c WHERE c.program_id = p.id AND c.status IN ('draft','in_progress','submitted'))`,
        [workspaceId],
      ),
    );
    let created = 0;
    for (const { id } of programs) {
      const r = await this.ctx.sql.run(async (tx) => {
        const p = await this.program(tx, workspaceId, id, true);
        return this.runTx(tx, p, p.createdBy!, null);
      });
      if (r.created) created += 1;
    }
    return { created };
  }

  private async accuracyFor(tx: SqlExecutor, p: Program, days: number) {
    const tol = p.tolerancePct;
    const [summary] = await tx.query<{ counts: number; lines: number; exact: number; within: number; systemValue: number; absVariance: number; netVariance: number }>(
      `SELECT count(DISTINCT c.id)::int AS counts, count(x.id)::int AS lines,
              count(x.id) FILTER (WHERE x.counted_qty = x.system_qty)::int AS exact,
              count(x.id) FILTER (WHERE abs(x.counted_qty - x.system_qty) <= greatest(abs(x.system_qty), 1) * $3 / 100.0)::int AS within,
              coalesce(sum(abs(x.system_qty) * x.unit_cost), 0)::float AS "systemValue",
              coalesce(sum(abs(x.counted_qty - x.system_qty) * x.unit_cost), 0)::float AS "absVariance",
              coalesce(sum((x.counted_qty - x.system_qty) * x.unit_cost), 0)::float AS "netVariance"
         FROM scm_stock_counts c JOIN scm_stock_count_lines x ON x.count_id = c.id
        WHERE c.warehouse_id = $1 AND c.status = 'posted' AND x.counted_qty IS NOT NULL AND c.posted_at > now() - make_interval(days => $2::int)`,
      [p.warehouseId, days, tol],
    );
    const lines = summary?.lines ?? 0;
    return {
      summary: {
        counts: summary?.counts ?? 0, lines,
        accuracyPct: lines ? Math.round(((summary?.within ?? 0) / lines) * 1000) / 10 : null,
        exactPct: lines ? Math.round(((summary?.exact ?? 0) / lines) * 1000) / 10 : null,
        valueAccuracyPct: summary?.systemValue ? Math.round(Math.max(0, 1 - (summary.absVariance ?? 0) / summary.systemValue) * 1000) / 10 : null,
        absVariance: money(summary?.absVariance ?? 0),
        netVariance: money(summary?.netVariance ?? 0),
      },
    };
  }

  /** Inventory record accuracy: share of counted lines within tolerance, by count, month and item. */
  async accuracy(actor: Actor, workspaceId: string, id: string, query: z.infer<typeof accuracyQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const cost = this.ctx.access.canSeeCost(scope);
      const p = await this.program(tx, workspaceId, id);
      const { summary } = await this.accuracyFor(tx, p, query.days);
      const trend = await tx.query<{ month: string; lines: number; within: number }>(
        `SELECT to_char(date_trunc('month', c.posted_at), 'YYYY-MM') AS month, count(x.id)::int AS lines,
                count(x.id) FILTER (WHERE abs(x.counted_qty - x.system_qty) <= greatest(abs(x.system_qty), 1) * $3 / 100.0)::int AS within
           FROM scm_stock_counts c JOIN scm_stock_count_lines x ON x.count_id = c.id
          WHERE c.warehouse_id = $1 AND c.status = 'posted' AND x.counted_qty IS NOT NULL AND c.posted_at > now() - make_interval(days => $2::int)
          GROUP BY 1 ORDER BY 1`,
        [p.warehouseId, query.days, p.tolerancePct],
      );
      const counts = await tx.query(
        `SELECT c.id, c.number, c.posted_at AS "postedAt", c.program_id IS NOT NULL AS "fromProgram", count(x.id)::int AS lines,
                count(x.id) FILTER (WHERE x.counted_qty <> x.system_qty)::int AS "varianceLines",
                ${cost ? 'coalesce(sum((x.counted_qty - x.system_qty) * x.unit_cost), 0)::float' : 'NULL::float'} AS "netVariance"
           FROM scm_stock_counts c JOIN scm_stock_count_lines x ON x.count_id = c.id
          WHERE c.warehouse_id = $1 AND c.status = 'posted' AND c.posted_at > now() - make_interval(days => $2::int)
          GROUP BY c.id ORDER BY c.posted_at DESC LIMIT 50`,
        [p.warehouseId, query.days],
      );
      const offenders = await tx.query(
        `SELECT x.item_id AS "itemId", i.sku, i.name, count(*)::int AS counted, count(*) FILTER (WHERE x.counted_qty <> x.system_qty)::int AS misses,
                sum(abs(x.counted_qty - x.system_qty))::float AS "absQty",
                ${cost ? 'sum(abs(x.counted_qty - x.system_qty) * x.unit_cost)::float' : 'NULL::float'} AS "absValue"
           FROM scm_stock_counts c JOIN scm_stock_count_lines x ON x.count_id = c.id JOIN scm_items i ON i.id = x.item_id
          WHERE c.warehouse_id = $1 AND c.status = 'posted' AND x.counted_qty IS NOT NULL AND c.posted_at > now() - make_interval(days => $2::int)
          GROUP BY x.item_id, i.sku, i.name HAVING count(*) FILTER (WHERE x.counted_qty <> x.system_qty) > 0
          ORDER BY ${cost ? '"absValue"' : '"absQty"'} DESC LIMIT 20`,
        [p.warehouseId, query.days],
      );
      return {
        program: p, days: query.days, currency: scope.settings.baseCurrency,
        summary: cost ? summary : { ...summary, absVariance: null, netVariance: null },
        trend: trend.map((t) => ({ ...t, accuracyPct: t.lines ? Math.round((t.within / t.lines) * 1000) / 10 : null })),
        counts, offenders,
      };
    });
  }
}
