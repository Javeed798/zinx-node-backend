import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import { addDaysIso, audit, todayIso } from '../supply/common.js';
import type { Actor } from '../types/actor.js';
import { type Metric, METRIC_BY_KEY, METRICS } from './metrics.js';

export const INS_SLUGS = { dashboards: 'insights.dashboards', goals: 'insights.goals' } as const;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const RANGES = ['month', 'last_month', 'quarter', 'last_30', 'last_90', 'ytd', 'year', 'custom'] as const;

export const rangeQuery = z.object({
  range: z.enum(RANGES).default('month'),
  from: z.string().regex(ISO).optional(),
  to: z.string().regex(ISO).optional(),
});
const tile = z.object({ metric: z.string().refine((k) => METRIC_BY_KEY.has(k), 'Unknown metric'), view: z.enum(['number', 'trend']).default('number') });
export const dashboardBody = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  tiles: z.array(tile).max(24).default([]),
  isShared: z.boolean().default(false),
});
export const dashboardPatch = dashboardBody.partial();
export const goalBody = z.object({
  metricKey: z.string().refine((k) => METRIC_BY_KEY.has(k), 'Unknown metric'),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  target: z.coerce.number().min(-1e13).max(1e13),
  baseline: z.coerce.number().min(-1e13).max(1e13).nullable().optional(),
  startDate: z.string().regex(ISO),
  endDate: z.string().regex(ISO),
  ownerId: z.string().uuid().nullable().optional(),
});
export const goalPatch = goalBody.partial();
export const goalListQuery = z.object({ status: z.enum(['active', 'closed', 'all']).default('active'), mine: z.coerce.boolean().optional() });
export const checkinBody = z.object({
  confidence: z.enum(['on_track', 'at_risk', 'off_track']),
  note: z.string().trim().max(4000).nullable().optional(),
});

type InsightsScope = PeopleScope & { actor: Actor; visible: Metric[]; levels: Record<string, number> };
type Period = { from: string; to: string; prevFrom: string; prevTo: string; label: string };

const firstOfMonth = (iso: string) => `${iso.slice(0, 7)}-01`;
function addMonths(iso: string, n: number) {
  const d = new Date(`${firstOfMonth(iso)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** Half-open window plus the equally long window just before it. */
export function periodOf(query: z.infer<typeof rangeQuery>, today = todayIso()): Period {
  const tomorrow = addDaysIso(today, 1);
  let from: string;
  let to = tomorrow;
  let prevFrom: string | null = null;
  let label: string;
  switch (query.range) {
    case 'last_month':
      from = addMonths(today, -1);
      to = firstOfMonth(today);
      prevFrom = addMonths(today, -2);
      label = 'Last month';
      break;
    case 'quarter': {
      const m = Number(today.slice(5, 7));
      from = `${today.slice(0, 4)}-${String(m - ((m - 1) % 3)).padStart(2, '0')}-01`;
      prevFrom = addMonths(from, -3);
      label = 'This quarter';
      break;
    }
    case 'last_30':
      from = addDaysIso(today, -29);
      label = 'Last 30 days';
      break;
    case 'last_90':
      from = addDaysIso(today, -89);
      label = 'Last 90 days';
      break;
    case 'ytd':
    case 'year':
      from = `${today.slice(0, 4)}-01-01`;
      prevFrom = `${Number(today.slice(0, 4)) - 1}-01-01`;
      label = 'Year to date';
      break;
    case 'custom': {
      if (!query.from || !query.to) throw new ValidationError({ from: 'Pick both dates for a custom range' });
      if (query.to < query.from) throw new ValidationError({ to: 'Ends before it starts' });
      if (daysBetween(query.from, query.to) > 3660) throw new ValidationError({ to: 'Keep the range under ten years' });
      from = query.from;
      to = addDaysIso(query.to, 1);
      label = `${query.from} – ${query.to}`;
      break;
    }
    default:
      from = firstOfMonth(today);
      prevFrom = addMonths(today, -1);
      label = 'This month';
  }
  // Compare like with like: a partial period against the same number of days of the one before.
  const length = daysBetween(from, to);
  const pf = prevFrom ?? addDaysIso(from, -length);
  const pt = prevFrom ? addDaysIso(prevFrom, Math.min(length, daysBetween(prevFrom, from))) : from;
  return { from, to, prevFrom: pf, prevTo: pt, label };
}

function change(value: number | null, previous: number | null) {
  if (value === null || previous === null) return null;
  if (previous === 0) return value === 0 ? 0 : null;
  return Math.round(((value - previous) / Math.abs(previous)) * 1000) / 10;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const round = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

/** Evaluates metrics in one round trip. `$1` workspace, then the window bounds as dates. */
async function evaluate(tx: SqlExecutor, workspaceId: string, metrics: readonly Metric[], from: string, to: string): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (!metrics.length) return out;
  const cols = metrics.map((m, i) => `(${m.sql('$2::date', '$3::date')})::float AS m${i}`);
  const [row] = await tx.query<Record<string, unknown>>(`SELECT ${cols.join(', ')}`, [workspaceId, from, to]);
  metrics.forEach((m, i) => out.set(m.key, round(num(row?.[`m${i}`]))));
  return out;
}

/** Twelve monthly values per metric, oldest first; `current` metrics only have the latest month. */
async function monthly(tx: SqlExecutor, workspaceId: string, metrics: readonly Metric[], today = todayIso()) {
  const out = new Map<string, { month: string; value: number | null }[]>();
  const historical = metrics.filter((m) => !m.current);
  if (!historical.length) return out;
  const start = addMonths(today, -11);
  const cols = historical.map((m, i) => `(${m.sql('g::date', "least((g + interval '1 month')::date, $3::date)")})::float AS m${i}`);
  const rows = await tx.query<Record<string, unknown>>(
    `SELECT g::date::text AS month, ${cols.join(', ')}
       FROM generate_series($2::date, date_trunc('month', $3::date - 1)::date, interval '1 month') g ORDER BY g`,
    [workspaceId, start, addDaysIso(today, 1)],
  );
  historical.forEach((m, i) => out.set(m.key, rows.map((r) => ({ month: String(r.month), value: round(num(r[`m${i}`])) }))));
  return out;
}

function describe(m: Metric) {
  return {
    key: m.key, label: m.label, description: m.description, module: m.module, unit: m.unit, better: m.better, kind: m.kind, current: m.current ?? false,
  };
}

type GoalRow = {
  id: string; metricKey: string; name: string; description: string | null; target: number; baseline: number | null; startDate: string; endDate: string;
  ownerId: string | null; ownerName: string | null; status: 'active' | 'closed'; finalValue: number | null; createdBy: string; createdAt: string; updatedAt: string;
  lastConfidence: string | null; lastCheckinAt: string | null;
};

/** Where a goal stands: straight-line pace for running totals, distance to target for rates and levels. */
export function assessGoal(metric: Metric, goal: { target: number; baseline: number | null; startDate: string; endDate: string }, value: number | null, today = todayIso()) {
  const span = Math.max(daysBetween(goal.startDate, addDaysIso(goal.endDate, 1)), 1);
  const elapsed = Math.min(Math.max(daysBetween(goal.startDate, addDaysIso(today, 1)), 0), span);
  const timeShare = elapsed / span;
  const ended = today > goal.endDate;
  const up = metric.better === 'up';
  const additive = metric.kind === 'flow' && (metric.unit === 'money' || metric.unit === 'count');
  if (value === null) return { progress: null, expected: null, timeShare, state: ended ? 'missed' : 'no_data' };
  const met = up ? value >= goal.target : value <= goal.target;
  const base = goal.baseline ?? (additive ? 0 : null);
  const progress = base !== null && goal.target !== base ? (value - base) / (goal.target - base) : goal.target !== 0 ? value / goal.target : met ? 1 : 0;
  if (ended) return { progress, expected: null, timeShare, state: met ? 'achieved' : 'missed' };
  if (met && (!additive || up)) return { progress, expected: null, timeShare, state: additive ? 'achieved' : 'on_track' };
  if (additive) {
    const expected = (base ?? 0) + (goal.target - (base ?? 0)) * timeShare;
    const ratio = expected === 0 ? 1 : value / expected;
    const score = up ? ratio : 2 - ratio;
    return { progress, expected: round(expected), timeShare, state: score >= 0.95 ? 'on_track' : score >= 0.8 ? 'at_risk' : 'behind' };
  }
  const gap = Math.abs(value - goal.target) / Math.max(Math.abs(goal.target), 1e-9);
  return { progress, expected: null, timeShare, state: gap <= 0.1 ? 'at_risk' : 'behind' };
}

/** Cross-module analytics: live KPIs, saved dashboards and KPI goals. */
export class InsightsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly people: PeopleAccess,
    private readonly permissions: PermissionService,
  ) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<InsightsScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    const all = base.privileged ? {} : await this.permissions.levelsForUser(actor);
    const levels: Record<string, number> = {};
    for (const s of [...Object.values(INS_SLUGS), ...new Set(METRICS.map((m) => m.slug))]) {
      levels[s] = base.privileged ? AccessLevel.ALL : (all[s] ?? 0);
    }
    const products = await tx.query<{ key: string }>(`SELECT product_key AS key FROM core_workspace_products WHERE workspace_id = $1`, [workspaceId]);
    const enabled = new Set(products.map((p) => p.key));
    const visible = METRICS.filter((m) => enabled.has(m.product) && (levels[m.slug] ?? 0) >= AccessLevel.READ);
    return { ...base, actor, levels, visible };
  }

  private can(scope: InsightsScope, slug: string, level: number) {
    return scope.privileged || (scope.levels[slug] ?? 0) >= level;
  }

  private async currency(tx: SqlExecutor, workspaceId: string) {
    const [row] = await tx.query<{ currency: string }>(
      `SELECT coalesce((SELECT upper(s.base_currency) FROM scm_settings s WHERE s.workspace_id = $1), 'USD') AS currency`,
      [workspaceId],
    );
    return row?.currency ?? 'USD';
  }

  private async snapshot(tx: SqlExecutor, scope: InsightsScope, metrics: readonly Metric[], period: Period, withSeries: boolean) {
    const now = await evaluate(tx, scope.workspaceId, metrics, period.from, period.to);
    const before = await evaluate(tx, scope.workspaceId, metrics.filter((m) => !m.current), period.prevFrom, period.prevTo);
    const series = withSeries ? await monthly(tx, scope.workspaceId, metrics) : new Map<string, { month: string; value: number | null }[]>();
    return metrics.map((m) => {
      const value = now.get(m.key) ?? null;
      const previous = m.current ? null : (before.get(m.key) ?? null);
      return { ...describe(m), value, previous, change: change(value, previous), series: series.get(m.key) ?? null };
    });
  }

  // ---- metrics

  async catalog(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      return { currency: await this.currency(tx, workspaceId), metrics: scope.visible.map(describe) };
    });
  }

  /** Every metric the viewer can see, grouped by module, with period-on-period change and a 12-month trend. */
  async overview(actor: Actor, workspaceId: string, query: z.infer<typeof rangeQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      const period = periodOf(query);
      const metrics = await this.snapshot(tx, scope, scope.visible, period, true);
      const modules = [...new Set(metrics.map((m) => m.module))].map((module) => ({ module, metrics: metrics.filter((m) => m.module === module) }));
      const movers = metrics
        .filter((m) => m.change !== null && Math.abs(m.change) >= 5 && m.previous !== null && m.previous !== 0)
        .map((m) => ({ key: m.key, label: m.label, module: m.module, unit: m.unit, change: m.change!, value: m.value, previous: m.previous,
          good: (m.change! > 0) === (m.better === 'up') }))
        .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
        .slice(0, 6);
      return { currency: await this.currency(tx, workspaceId), period, modules, movers };
    });
  }

  // ---- dashboards

  async dashboards(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      const items = await tx.query(
        `SELECT d.id, d.name, d.description, d.is_shared AS "isShared", jsonb_array_length(d.tiles)::int AS "tileCount",
                d.owner_id AS "ownerId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName", d.updated_at AS "updatedAt",
                (d.owner_id = $2) AS mine
           FROM ins_dashboards d LEFT JOIN core_users u ON u.id = d.owner_id
          WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND (d.owner_id = $2 OR d.is_shared)
          ORDER BY (d.owner_id = $2) DESC, d.name`,
        [workspaceId, actor.userId],
      );
      return { canCreate: this.can(scope, INS_SLUGS.dashboards, AccessLevel.WRITE), items };
    });
  }

  async dashboard(actor: Actor, workspaceId: string, id: string, query: z.infer<typeof rangeQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      const d = await this.loadDashboard(tx, scope, id);
      const period = periodOf(query);
      const tiles = (d.tiles as { metric: string; view: 'number' | 'trend' }[]);
      const wanted = scope.visible.filter((m) => tiles.some((t) => t.metric === m.key));
      const values = new Map((await this.snapshot(tx, scope, wanted, period, tiles.some((t) => t.view === 'trend'))).map((v) => [v.key, v]));
      return {
        ...d,
        canEdit: this.canEditDashboard(scope, d),
        currency: await this.currency(tx, workspaceId),
        period,
        tiles: tiles.map((t) => {
          const m = METRIC_BY_KEY.get(t.metric);
          const v = values.get(t.metric);
          return v ? { ...t, ...v, hidden: false } : { ...t, ...(m ? describe(m) : { key: t.metric, label: t.metric }), hidden: true };
        }),
      };
    });
  }

  async createDashboard(actor: Actor, workspaceId: string, body: z.infer<typeof dashboardBody>) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      if (!this.can(scope, INS_SLUGS.dashboards, AccessLevel.WRITE)) throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'You cannot create dashboards');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ins_dashboards (id, organization_id, workspace_id, name, description, tiles, is_shared, owner_id)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
        [id, scope.organizationId, workspaceId, body.name, body.description ?? null, JSON.stringify(body.tiles), body.isShared, actor.userId],
      );
      await this.audit(tx, scope, 'ins_dashboard', id, 'created', { tiles: body.tiles.length }, body.name);
      return id;
    });
    return this.dashboard(actor, workspaceId, id, { range: 'month' });
  }

  async updateDashboard(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof dashboardPatch>) {
    await this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      const d = await this.loadDashboard(tx, scope, id, true);
      if (!this.canEditDashboard(scope, d)) throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'Only the owner can change this dashboard');
      await tx.query(
        `UPDATE ins_dashboards SET name = coalesce($2, name), description = CASE WHEN $3 THEN $4 ELSE description END,
                tiles = coalesce($5::jsonb, tiles), is_shared = coalesce($6, is_shared), updated_at = now()
          WHERE id = $1`,
        [id, body.name ?? null, body.description !== undefined, body.description ?? null, body.tiles ? JSON.stringify(body.tiles) : null, body.isShared ?? null],
      );
      await this.audit(tx, scope, 'ins_dashboard', id, 'updated', { fields: Object.keys(body) }, String(d.name));
    });
    return this.dashboard(actor, workspaceId, id, { range: 'month' });
  }

  async deleteDashboard(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.dashboards);
      const d = await this.loadDashboard(tx, scope, id, true);
      if (!this.canEditDashboard(scope, d)) throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'Only the owner can delete this dashboard');
      await tx.query(`UPDATE ins_dashboards SET deleted_at = now() WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'ins_dashboard', id, 'deleted', {}, String(d.name));
      return { id, deleted: true };
    });
  }

  private canEditDashboard(scope: InsightsScope, d: { ownerId: string }) {
    return d.ownerId === scope.actor.userId || this.can(scope, INS_SLUGS.dashboards, AccessLevel.DELETE);
  }

  private async loadDashboard(tx: SqlExecutor, scope: InsightsScope, id: string, lock = false) {
    const rows = await tx.query<Record<string, unknown> & { ownerId: string; isShared: boolean }>(
      `SELECT d.id, d.name, d.description, d.tiles, d.is_shared AS "isShared", d.owner_id AS "ownerId",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName", d.updated_at AS "updatedAt"
         FROM ins_dashboards d LEFT JOIN core_users u ON u.id = d.owner_id
        WHERE d.id = $1 AND d.workspace_id = $2 AND d.deleted_at IS NULL ${lock ? 'FOR UPDATE OF d' : ''}`,
      [id, scope.workspaceId],
    );
    const d = rows[0];
    if (!d || (!d.isShared && d.ownerId !== scope.actor.userId && !scope.privileged)) throw new NotFoundError('Dashboard', id);
    return d;
  }

  // ---- goals

  async goals(actor: Actor, workspaceId: string, query: z.infer<typeof goalListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      const rows = await this.goalRows(tx, workspaceId, { status: query.status, ownerId: query.mine ? actor.userId : null });
      const items = await this.assess(tx, scope, rows);
      const counts = { on_track: 0, at_risk: 0, behind: 0, achieved: 0, missed: 0, no_data: 0 } as Record<string, number>;
      for (const g of items) if (g.state) counts[g.state] = (counts[g.state] ?? 0) + 1;
      return {
        currency: await this.currency(tx, workspaceId),
        canCreate: this.can(scope, INS_SLUGS.goals, AccessLevel.WRITE),
        counts,
        items,
      };
    });
  }

  async goal(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      return this.loadGoal(tx, scope, id);
    });
  }

  private async loadGoal(tx: SqlExecutor, scope: InsightsScope, id: string) {
    const rows = await this.goalRows(tx, scope.workspaceId, { id });
    const row = rows[0];
    if (!row) throw new NotFoundError('Goal', id);
    const [goal] = await this.assess(tx, scope, rows);
    const metric = METRIC_BY_KEY.get(row.metricKey);
    const checkins = await tx.query(
      `SELECT c.id, c.confidence, c.value::float AS value, c.note, c.created_at AS "createdAt", c.author_id AS "authorId",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "authorName"
         FROM ins_goal_checkins c LEFT JOIN core_users u ON u.id = c.author_id WHERE c.goal_id = $1 ORDER BY c.created_at DESC LIMIT 50`,
      [id],
    );
    const visible = metric && scope.visible.some((m) => m.key === metric.key);
    const series = visible && metric && !metric.current ? (await monthly(tx, scope.workspaceId, [metric])).get(metric.key) ?? null : null;
    return {
      ...goal,
      series: series?.filter((s) => s.month >= firstOfMonth(row.startDate) && s.month <= row.endDate) ?? null,
      checkins,
      currency: await this.currency(tx, scope.workspaceId),
    };
  }

  async createGoal(actor: Actor, workspaceId: string, body: z.infer<typeof goalBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      if (!this.can(scope, INS_SLUGS.goals, AccessLevel.WRITE)) throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'You cannot set goals');
      this.checkGoal(scope, body.metricKey, body.startDate, body.endDate);
      if (body.ownerId) await this.checkMember(tx, workspaceId, body.ownerId);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ins_goals (id, organization_id, workspace_id, metric_key, name, description, target, baseline, start_date, end_date, owner_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, body.metricKey, body.name, body.description ?? null, body.target, body.baseline ?? null,
          body.startDate, body.endDate, body.ownerId ?? actor.userId, actor.userId],
      );
      await this.audit(tx, scope, 'ins_goal', id, 'created', { metricKey: body.metricKey, target: body.target }, body.name);
      return this.loadGoal(tx, scope, id);
    });
  }

  async updateGoal(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof goalPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      const current = await this.lockGoal(tx, scope, id);
      if (current.status === 'closed') throw new ValidationError({ status: 'Reopen the goal before changing it' });
      this.checkGoal(scope, body.metricKey ?? current.metricKey, body.startDate ?? current.startDate, body.endDate ?? current.endDate);
      if (body.ownerId) await this.checkMember(tx, workspaceId, body.ownerId);
      await tx.query(
        `UPDATE ins_goals SET metric_key = coalesce($2, metric_key), name = coalesce($3, name),
                description = CASE WHEN $4 THEN $5 ELSE description END, target = coalesce($6, target),
                baseline = CASE WHEN $7 THEN $8 ELSE baseline END, start_date = coalesce($9::date, start_date), end_date = coalesce($10::date, end_date),
                owner_id = CASE WHEN $11 THEN $12 ELSE owner_id END, updated_at = now()
          WHERE id = $1`,
        [id, body.metricKey ?? null, body.name ?? null, body.description !== undefined, body.description ?? null, body.target ?? null,
          body.baseline !== undefined, body.baseline ?? null, body.startDate ?? null, body.endDate ?? null, body.ownerId !== undefined, body.ownerId ?? null],
      );
      await this.audit(tx, scope, 'ins_goal', id, 'updated', { fields: Object.keys(body) }, body.name ?? current.name);
      return this.loadGoal(tx, scope, id);
    });
  }

  /** Closes a goal, freezing its final value; reopening clears it. */
  async setGoalStatus(actor: Actor, workspaceId: string, id: string, status: 'active' | 'closed') {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      const current = await this.lockGoal(tx, scope, id);
      const metric = METRIC_BY_KEY.get(current.metricKey);
      let final: number | null = null;
      if (status === 'closed' && metric) {
        const to = addDaysIso(current.endDate < todayIso() ? current.endDate : todayIso(), 1);
        final = (await evaluate(tx, workspaceId, [metric], current.startDate, to)).get(metric.key) ?? null;
      }
      await tx.query(
        `UPDATE ins_goals SET status = $2, final_value = $3, closed_at = CASE WHEN $2 = 'closed' THEN now() END, updated_at = now() WHERE id = $1`,
        [id, status, final],
      );
      await this.audit(tx, scope, 'ins_goal', id, status === 'closed' ? 'closed' : 'reopened', { final }, current.name);
      return this.loadGoal(tx, scope, id);
    });
  }

  async deleteGoal(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      const current = await this.lockGoal(tx, scope, id);
      if (current.createdBy !== actor.userId && !this.can(scope, INS_SLUGS.goals, AccessLevel.DELETE)) {
        throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'Only whoever set the goal, or an Insights admin, can delete it');
      }
      await tx.query(`UPDATE ins_goals SET deleted_at = now() WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'ins_goal', id, 'deleted', {}, current.name);
      return { id, deleted: true };
    });
  }

  async checkin(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof checkinBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      const current = await this.lockGoal(tx, scope, id, AccessLevel.WRITE);
      if (current.status === 'closed') throw new ValidationError({ status: 'This goal is closed' });
      const metric = METRIC_BY_KEY.get(current.metricKey);
      const value = metric ? (await evaluate(tx, workspaceId, [metric], current.startDate, addDaysIso(todayIso(), 1))).get(metric.key) ?? null : null;
      await tx.query(
        `INSERT INTO ins_goal_checkins (id, goal_id, author_id, confidence, value, note) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), id, actor.userId, body.confidence, value, body.note ?? null],
      );
      return this.loadGoal(tx, scope, id);
    });
  }

  async members(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, INS_SLUGS.goals);
      return tx.query(
        `SELECT u.id, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.email
           FROM core_members m JOIN core_users u ON u.id = m.user_id
          WHERE m.workspace_id = $1 AND m.deleted_at IS NULL ORDER BY 2 LIMIT 500`,
        [workspaceId],
      );
    });
  }

  private checkGoal(scope: InsightsScope, metricKey: string, start: string, end: string) {
    if (end < start) throw new ValidationError({ endDate: 'Ends before it starts' });
    if (!scope.visible.some((m) => m.key === metricKey)) throw new ValidationError({ metricKey: 'That metric is not available to you in this workspace' });
  }

  private async checkMember(tx: SqlExecutor, workspaceId: string, userId: string) {
    const rows = await tx.query(`SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, userId]);
    if (!rows[0]) throw new ValidationError({ ownerId: 'Pick someone in this workspace' });
  }

  private async lockGoal(tx: SqlExecutor, scope: InsightsScope, id: string, level: number = AccessLevel.UPDATE) {
    const rows = await tx.query<{ name: string; metricKey: string; startDate: string; endDate: string; status: string; ownerId: string | null; createdBy: string }>(
      `SELECT name, metric_key AS "metricKey", start_date::text AS "startDate", end_date::text AS "endDate", status, owner_id AS "ownerId", created_by AS "createdBy"
         FROM ins_goals WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const g = rows[0];
    if (!g) throw new NotFoundError('Goal', id);
    const mine = g.ownerId === scope.actor.userId || g.createdBy === scope.actor.userId;
    if (!mine && !this.can(scope, INS_SLUGS.goals, level)) throw new AuthorizationError('INSIGHTS_FORBIDDEN', 'Only the goal owner can change it');
    return g;
  }

  private goalRows(tx: SqlExecutor, workspaceId: string, filter: { id?: string; status?: 'active' | 'closed' | 'all'; ownerId?: string | null }) {
    const where = ['g.workspace_id = $1', 'g.deleted_at IS NULL'];
    const values: unknown[] = [workspaceId];
    if (filter.id) where.push(`g.id = $${values.push(filter.id)}`);
    if (filter.status && filter.status !== 'all') where.push(`g.status = $${values.push(filter.status)}`);
    if (filter.ownerId) where.push(`g.owner_id = $${values.push(filter.ownerId)}`);
    return tx.query<GoalRow>(
      `SELECT g.id, g.metric_key AS "metricKey", g.name, g.description, g.target::float AS target, g.baseline::float AS baseline,
              g.start_date::text AS "startDate", g.end_date::text AS "endDate", g.owner_id AS "ownerId",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName", g.status, g.final_value::float AS "finalValue",
              g.created_by AS "createdBy", g.created_at AS "createdAt", g.updated_at AS "updatedAt",
              (SELECT c.confidence FROM ins_goal_checkins c WHERE c.goal_id = g.id ORDER BY c.created_at DESC LIMIT 1) AS "lastConfidence",
              (SELECT c.created_at FROM ins_goal_checkins c WHERE c.goal_id = g.id ORDER BY c.created_at DESC LIMIT 1) AS "lastCheckinAt"
         FROM ins_goals g LEFT JOIN core_users u ON u.id = g.owner_id
        WHERE ${where.join(' AND ')}
        ORDER BY g.status, g.end_date, g.name LIMIT 300`,
      values,
    );
  }

  private async assess(tx: SqlExecutor, scope: InsightsScope, rows: GoalRow[]) {
    const today = todayIso();
    const out = [];
    for (const g of rows) {
      const metric = METRIC_BY_KEY.get(g.metricKey);
      const visible = !!metric && scope.visible.some((m) => m.key === g.metricKey);
      let value: number | null = null;
      if (g.status === 'closed') value = g.finalValue;
      else if (metric && visible && g.startDate <= today) {
        const to = addDaysIso(g.endDate < today ? g.endDate : today, 1);
        value = (await evaluate(tx, scope.workspaceId, [metric], g.startDate, to)).get(metric.key) ?? null;
      }
      const a = metric && visible ? assessGoal(metric, g, value, g.status === 'closed' ? addDaysIso(g.endDate, 1) : today) : null;
      out.push({
        ...g,
        metric: metric ? describe(metric) : null,
        restricted: !visible,
        value: visible ? value : null,
        progress: a?.progress ?? null,
        expected: a?.expected ?? null,
        timeShare: a?.timeShare ?? null,
        state: g.startDate > today && g.status === 'active' ? 'not_started' : (a?.state ?? null),
        canEdit: g.ownerId === scope.actor.userId || g.createdBy === scope.actor.userId || this.can(scope, INS_SLUGS.goals, AccessLevel.UPDATE),
      });
    }
    return out;
  }

  private audit(tx: SqlExecutor, scope: InsightsScope, entity: string, entityId: string, action: string, data: Record<string, unknown>, ref: string) {
    return audit(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      actor: { type: 'user', id: scope.userId },
      entity,
      entityId,
      entityRef: ref,
      action,
      data,
    });
  }
}
