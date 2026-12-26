import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalEngine, ApprovalOutcome, ApprovalPolicyDefault, ApprovalRequestRow } from '../../approvals/engine.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { audit, money, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import { assertSegments, type LineSegments } from '../journal.js';
import { fiscalPeriods, fiscalYearOf } from './close.service.js';

export const PLAN_APPROVAL_TYPE = 'fin_plan';
export const PLAN_APPROVAL_DEFAULTS: readonly ApprovalPolicyDefault[] = [
  {
    name: 'Budget approval',
    description: 'Budgets and forecasts are approved by a workspace admin before they become the plan of record.',
    priority: 100,
    conditions: [],
    steps: [{ name: 'Finance leadership', approvers: [{ type: 'workspace_admin' }], slaHours: 72 }],
  },
];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const month = z.string().regex(/^\d{4}-\d{2}-01$/, 'Use the first day of the month (YYYY-MM-01)');
const scenario = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]{1,30}$/, 'Use lowercase letters, digits and underscores');
const segmentFields = {
  departmentId: z.string().uuid().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  classId: z.string().uuid().nullable().optional(),
};

export const planBody = z.object({
  name: z.string().trim().min(2).max(120),
  kind: z.enum(['budget', 'forecast']).default('budget'),
  scenario: scenario.default('base'),
  fiscalYear: z.number().int().min(1990).max(2200),
  notes: z.string().trim().max(2000).nullable().optional(),
  seed: z
    .discriminatedUnion('method', [
      z.object({ method: z.literal('blank') }),
      z.object({
        method: z.literal('actuals'),
        fiscalYear: z.number().int().min(1990).max(2200),
        growthPct: z.number().min(-100).max(1000).default(0),
        includeSegments: z.boolean().default(false),
      }),
      z.object({ method: z.literal('plan'), planId: z.string().uuid(), adjustPct: z.number().min(-100).max(1000).default(0) }),
    ])
    .default({ method: 'blank' }),
});
export const planPatch = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  scenario: scenario.optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export const plansQuery = z.object({ fiscalYear: z.coerce.number().int().min(1990).max(2200).optional(), kind: z.enum(['budget', 'forecast']).optional() });
export const cellsBody = z.object({
  cells: z
    .array(z.object({ accountId: z.string().uuid(), period: month, amount: z.coerce.number().min(-1e13).max(1e13), note: z.string().trim().max(300).nullable().optional(), ...segmentFields }))
    .min(1)
    .max(5000),
});
export const spreadBody = z.object({
  accountId: z.string().uuid(),
  ...segmentFields,
  total: z.coerce.number().min(-1e13).max(1e13),
  method: z.enum(['even', 'seasonal']).default('even'),
});
export const adjustBody = z.object({
  pct: z.number().min(-100).max(1000),
  accountType: z.enum(['revenue', 'expense', 'asset', 'liability', 'equity']).optional(),
  accountIds: z.array(z.string().uuid()).max(500).optional(),
  fromPeriod: month.optional(),
});
export const forecastBody = z.object({ actualsThrough: isoDate });
export const varianceQuery = z.object({
  planId: z.string().uuid().optional(),
  fiscalYear: z.coerce.number().int().min(1990).max(2200).optional(),
  from: month.optional(),
  to: month.optional(),
  groupBy: z.enum(['account', 'department', 'location', 'project', 'class']).default('account'),
  departmentId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  classId: z.string().uuid().optional(),
});
export const compareQuery = z.object({
  planIds: z
    .string()
    .transform((v) => [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))])
    .pipe(z.array(z.string().uuid()).min(1).max(6)),
});

type PlanRow = {
  id: string;
  organizationId: string;
  name: string;
  kind: 'budget' | 'forecast';
  scenario: string;
  fiscalYear: number;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'locked' | 'archived';
  version: number;
  sourcePlanId: string | null;
  isPrimary: boolean;
  actualsThrough: string | null;
  notes: string | null;
  approvalRequestId: string | null;
};

type Cell = LineSegments & { accountId: string; period: string; amount: number; note?: string | null | undefined };
type ActualRow = { accountId: string; accountType: string; period: string; departmentId: string | null; locationId: string | null; projectId: string | null; classId: string | null; amount: number };

const EDITABLE = ['draft', 'rejected'];
const PL = ['revenue', 'expense'];

export const dimKey = (s: LineSegments) => [s.departmentId, s.locationId, s.projectId, s.classId].map((v) => v ?? '-').join(':');
const shiftMonth = (period: string, months: number) => {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + months;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}-01`;
};
const monthOf = (date: string) => `${date.slice(0, 7)}-01`;

const PLAN_SELECT = `
  SELECT p.id, p.organization_id AS "organizationId", p.name, p.kind, p.scenario, p.fiscal_year AS "fiscalYear",
         p.period_start::text AS "periodStart", p.period_end::text AS "periodEnd", p.currency, p.status, p.version,
         p.source_plan_id AS "sourcePlanId", p.is_primary AS "isPrimary", p.actuals_through::text AS "actualsThrough",
         p.notes, p.approval_request_id AS "approvalRequestId"
    FROM fin_plans p`;

/**
 * Budgets, forecasts and scenarios on the general ledger's own accounts and segments, with
 * budget-vs-actual variance, rolling forecasts (actuals to date + plan for the rest) and
 * side-by-side scenario comparison. Plans are approved through the platform approval engine.
 */
export class PlanningService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly approvals: ApprovalEngine | null,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, id: string, action: string, data: Record<string, unknown>, ref: string | null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity: 'fin_plan', entityId: id, entityRef: ref, action, data });
  }

  private requireLevel(scope: FinanceScope, level: number, message: string) {
    if (!scope.privileged && scope.level < level) throw new AuthorizationError('FIN_FORBIDDEN', message);
  }

  private months(plan: Pick<PlanRow, 'periodStart'>) {
    return Array.from({ length: 12 }, (_, i) => shiftMonth(plan.periodStart, i));
  }

  private async plan(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<PlanRow> {
    const rows = await tx.query<PlanRow>(`${PLAN_SELECT} WHERE p.id = $1 AND p.workspace_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Plan', id);
    return rows[0];
  }

  private assertEditable(plan: PlanRow) {
    if (!EDITABLE.includes(plan.status)) {
      throw new DomainError('FIN_PLAN_LOCKED', plan.status === 'submitted' ? 'This plan is waiting for approval' : 'Approved plans are read-only; create a new version to change it');
    }
  }

  /** Signed natural-balance actuals per account, month and segments. */
  private async actuals(tx: SqlExecutor, workspaceId: string, from: string, to: string, filters: LineSegments = {}, plOnly = true): Promise<ActualRow[]> {
    const p = new Params([workspaceId, from, to]);
    const where = ['l.workspace_id = $1', `e.entry_date >= $2::date`, `e.entry_date <= $3::date`];
    if (plOnly) where.push(`a.account_type IN ('revenue','expense')`);
    for (const [key, column] of [['departmentId', 'department_id'], ['locationId', 'location_id'], ['projectId', 'project_id'], ['classId', 'class_id']] as const) {
      const value = filters[key];
      if (value) where.push(`l.${column} = ${p.add(value)}`);
    }
    return tx.query<ActualRow>(
      `SELECT l.account_id AS "accountId", a.account_type AS "accountType", date_trunc('month', e.entry_date)::date::text AS period,
              l.department_id AS "departmentId", l.location_id AS "locationId", l.project_id AS "projectId", l.class_id AS "classId",
              sum(CASE WHEN a.account_type IN ('asset','expense') THEN l.debit - l.credit ELSE l.credit - l.debit END)::float AS amount
         FROM fin_journal_lines l
         JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
         JOIN fin_accounts a ON a.id = l.account_id
        WHERE ${where.join(' AND ')}
        GROUP BY 1, 2, 3, 4, 5, 6, 7`,
      p.values,
    );
  }

  private async writeCells(tx: SqlExecutor, planId: string, workspaceId: string, userId: string, cells: readonly Cell[]) {
    for (const c of cells) {
      const amount = money(c.amount);
      const key = dimKey(c);
      if (amount === 0) {
        await tx.query(`DELETE FROM fin_plan_lines WHERE plan_id = $1 AND account_id = $2 AND dim_key = $3 AND period_start = $4`, [planId, c.accountId, key, c.period]);
        continue;
      }
      await tx.query(
        `INSERT INTO fin_plan_lines (id, plan_id, workspace_id, account_id, department_id, location_id, project_id, class_id, dim_key, period_start, amount, note, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (plan_id, account_id, dim_key, period_start)
         DO UPDATE SET amount = EXCLUDED.amount, note = coalesce(EXCLUDED.note, fin_plan_lines.note), updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [randomUUID(), planId, workspaceId, c.accountId, c.departmentId ?? null, c.locationId ?? null, c.projectId ?? null, c.classId ?? null, key, c.period, amount, c.note ?? null, userId],
      );
    }
    await tx.query(`UPDATE fin_plans SET updated_at = now() WHERE id = $1`, [planId]);
  }

  private async assertCells(tx: SqlExecutor, workspaceId: string, plan: PlanRow, cells: readonly Cell[]) {
    const months = new Set(this.months(plan));
    const outside = cells.find((c) => !months.has(c.period));
    if (outside) throw new DomainError('FIN_PLAN_PERIOD', `${outside.period} is outside fiscal year ${plan.fiscalYear}`);
    const ids = [...new Set(cells.map((c) => c.accountId))];
    const found = await tx.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE workspace_id = $1 AND id = ANY($2::uuid[])`, [workspaceId, ids]);
    if (found.length !== ids.length) throw new DomainError('FIN_UNKNOWN_ACCOUNT', 'One of the accounts does not exist in this workspace');
    await assertSegments(tx, workspaceId, cells);
  }

  // ---- plans

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof plansQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1'];
      if (query.fiscalYear) where.push(`p.fiscal_year = ${p.add(query.fiscalYear)}`);
      if (query.kind) where.push(`p.kind = ${p.add(query.kind)}`);
      const items = await tx.query(
        `SELECT p.id, p.name, p.kind, p.scenario, p.fiscal_year AS "fiscalYear", p.period_start::text AS "periodStart", p.period_end::text AS "periodEnd",
                p.currency, p.status, p.version, p.is_primary AS "isPrimary", p.actuals_through::text AS "actualsThrough", p.updated_at AS "updatedAt",
                p.source_plan_id AS "sourcePlanId", sp.name AS "sourcePlanName",
                coalesce(sum(l.amount) FILTER (WHERE a.account_type = 'revenue'), 0)::float AS revenue,
                coalesce(sum(l.amount) FILTER (WHERE a.account_type = 'expense'), 0)::float AS expense,
                count(DISTINCT (l.account_id, l.dim_key))::int AS rows,
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
                trim(concat_ws(' ', au.first_name, au.last_name)) AS "approvedByName", p.approved_at AS "approvedAt"
           FROM fin_plans p
           LEFT JOIN fin_plans sp ON sp.id = p.source_plan_id
           LEFT JOIN fin_plan_lines l ON l.plan_id = p.id
           LEFT JOIN fin_accounts a ON a.id = l.account_id
           LEFT JOIN core_users u ON u.id = p.created_by
           LEFT JOIN core_users au ON au.id = p.approved_by
          WHERE ${where.join(' AND ')}
          GROUP BY p.id, sp.name, u.first_name, u.last_name, au.first_name, au.last_name
          ORDER BY p.fiscal_year DESC, p.is_primary DESC, p.kind, p.updated_at DESC`,
        p.values,
      );
      const currentYear = fiscalYearOf(todayIso(), scope.settings.fiscalYearStartMonth);
      return {
        currency: scope.settings.baseCurrency,
        currentFiscalYear: currentYear,
        items: items.map((i) => ({ ...i, netIncome: money(Number(i.revenue) - Number(i.expense)) })),
      };
    });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof planBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      await this.assertNameFree(tx, workspaceId, body.name, null);
      const periods = fiscalPeriods(body.fiscalYear, scope.settings.fiscalYearStartMonth);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_plans (id, organization_id, workspace_id, name, kind, scenario, fiscal_year, period_start, period_end, currency, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, body.name, body.kind, body.scenario, body.fiscalYear, periods[0]!.periodStart, periods[11]!.periodEnd,
          scope.settings.baseCurrency, body.notes ?? null, actor.userId],
      );
      const plan = await this.plan(tx, workspaceId, id);
      let seeded = 0;
      if (body.seed.method === 'actuals') {
        const source = fiscalPeriods(body.seed.fiscalYear, scope.settings.fiscalYearStartMonth);
        const offset = (body.fiscalYear - body.seed.fiscalYear) * 12;
        const factor = 1 + body.seed.growthPct / 100;
        const rows = await this.actuals(tx, workspaceId, source[0]!.periodStart, source[11]!.periodEnd);
        const cells = new Map<string, Cell>();
        for (const r of rows) {
          const dims = body.seed.includeSegments ? { departmentId: r.departmentId, locationId: r.locationId, projectId: r.projectId, classId: r.classId } : {};
          const period = shiftMonth(r.period, offset);
          const key = `${r.accountId}|${dimKey(dims)}|${period}`;
          const cell = cells.get(key) ?? { accountId: r.accountId, period, amount: 0, ...dims };
          cell.amount += r.amount * factor;
          cells.set(key, cell);
        }
        await this.writeCells(tx, id, workspaceId, actor.userId, [...cells.values()]);
        seeded = [...cells.values()].filter((c) => money(c.amount) !== 0).length;
      } else if (body.seed.method === 'plan') {
        const source = await this.plan(tx, workspaceId, body.seed.planId);
        seeded = await this.copyLines(tx, source, plan, actor.userId, body.seed.adjustPct);
      }
      await this.audit(tx, scope, id, 'created', { kind: body.kind, scenario: body.scenario, fiscalYear: body.fiscalYear, seed: body.seed.method, seeded }, body.name);
      return { id, seeded };
    });
  }

  private async copyLines(tx: SqlExecutor, source: PlanRow, target: PlanRow, userId: string, adjustPct: number): Promise<number> {
    const offset = (target.fiscalYear - source.fiscalYear) * 12;
    const rows = await tx.query<{ n: number }>(
      `WITH ins AS (
         INSERT INTO fin_plan_lines (id, plan_id, workspace_id, account_id, department_id, location_id, project_id, class_id, dim_key, period_start, amount, note, updated_by)
         SELECT gen_random_uuid(), $2, workspace_id, account_id, department_id, location_id, project_id, class_id, dim_key,
                (period_start + make_interval(months => $3))::date, round(amount * $4, 2), note, $5
           FROM fin_plan_lines WHERE plan_id = $1 AND round(amount * $4, 2) <> 0
         RETURNING 1)
       SELECT count(*)::int AS n FROM ins`,
      [source.id, target.id, offset, 1 + adjustPct / 100, userId],
    );
    return rows[0]?.n ?? 0;
  }

  private async assertNameFree(tx: SqlExecutor, workspaceId: string, name: string, exceptId: string | null) {
    const rows = await tx.query(`SELECT 1 FROM fin_plans WHERE workspace_id = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`, [workspaceId, name, exceptId]);
    if (rows.length) throw new ConflictError('FIN_PLAN_NAME_TAKEN', `A plan called “${name}” already exists`);
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id);
      const months = this.months(plan);
      const lines = await tx.query<{
        accountId: string; code: string; name: string; accountType: string; dimKey: string; period: string; amount: number; note: string | null;
        departmentId: string | null; departmentName: string | null; locationId: string | null; locationName: string | null;
        projectId: string | null; projectName: string | null; classId: string | null; className: string | null;
      }>(
        `SELECT l.account_id AS "accountId", a.code, a.name, a.account_type AS "accountType", l.dim_key AS "dimKey",
                l.period_start::text AS period, l.amount::float AS amount, l.note,
                l.department_id AS "departmentId", dep.name AS "departmentName", l.location_id AS "locationId", loc.name AS "locationName",
                l.project_id AS "projectId", prj.name AS "projectName", l.class_id AS "classId", cls.name AS "className"
           FROM fin_plan_lines l JOIN fin_accounts a ON a.id = l.account_id
           LEFT JOIN cfg_options dep ON dep.id = l.department_id
           LEFT JOIN peo_locations loc ON loc.id = l.location_id
           LEFT JOIN prj_projects prj ON prj.id = l.project_id
           LEFT JOIN fin_classes cls ON cls.id = l.class_id
          WHERE l.plan_id = $1 ORDER BY a.code, l.dim_key, l.period_start`,
        [id],
      );
      const rows = new Map<string, Record<string, unknown> & { cells: Record<string, number>; total: number }>();
      for (const l of lines) {
        const key = `${l.accountId}|${l.dimKey}`;
        let row = rows.get(key);
        if (!row) {
          row = {
            key, accountId: l.accountId, code: l.code, name: l.name, accountType: l.accountType,
            departmentId: l.departmentId, departmentName: l.departmentName, locationId: l.locationId, locationName: l.locationName,
            projectId: l.projectId, projectName: l.projectName, classId: l.classId, className: l.className,
            cells: {}, total: 0,
          };
          rows.set(key, row);
        }
        row.cells[l.period] = l.amount;
        row.total = money(row.total + l.amount);
      }
      const byType = (type: string, period: string) => lines.filter((l) => l.accountType === type && l.period === period).reduce((s, l) => s + l.amount, 0);
      const totals = months.map((m) => {
        const revenue = money(byType('revenue', m));
        const expense = money(byType('expense', m));
        return { period: m, revenue, expense, netIncome: money(revenue - expense) };
      });
      const request = plan.approvalRequestId
        ? (await tx.query(`SELECT id, status, current_step AS "currentStep" FROM core_approval_requests WHERE id = $1`, [plan.approvalRequestId]))[0] ?? null
        : null;
      return {
        ...plan,
        editable: EDITABLE.includes(plan.status),
        currency: plan.currency || scope.settings.baseCurrency,
        months: months.map((m, i) => ({ period: m, label: fiscalPeriods(plan.fiscalYear, scope.settings.fiscalYearStartMonth)[i]?.name ?? m })),
        rows: [...rows.values()],
        totals,
        summary: {
          revenue: money(totals.reduce((s, t) => s + t.revenue, 0)),
          expense: money(totals.reduce((s, t) => s + t.expense, 0)),
          netIncome: money(totals.reduce((s, t) => s + t.netIncome, 0)),
        },
        approval: request,
      };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof planPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      if (plan.status === 'archived') throw new DomainError('FIN_PLAN_LOCKED', 'Archived plans cannot change');
      if (body.name) await this.assertNameFree(tx, workspaceId, body.name, id);
      if (body.scenario && !EDITABLE.includes(plan.status)) throw new DomainError('FIN_PLAN_LOCKED', 'The scenario of an approved plan cannot change');
      await tx.query(
        `UPDATE fin_plans SET name = coalesce($3, name), scenario = coalesce($4, scenario),
                notes = CASE WHEN $5::boolean THEN $6 ELSE notes END, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, body.name ?? null, body.scenario ?? null, body.notes !== undefined, body.notes ?? null],
      );
      await this.audit(tx, scope, id, 'updated', body, body.name ?? plan.name);
      return { id };
    });
  }

  async saveCells(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof cellsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      this.assertEditable(plan);
      await this.assertCells(tx, workspaceId, plan, body.cells);
      await this.writeCells(tx, id, workspaceId, actor.userId, body.cells);
      await this.audit(tx, scope, id, 'cells_saved', { cells: body.cells.length }, plan.name);
      return { id, saved: body.cells.length };
    });
  }

  /** Spreads an annual amount over the twelve months: evenly, or in the shape of last year's actuals. */
  async spread(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof spreadBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      this.assertEditable(plan);
      const months = this.months(plan);
      let weights = months.map(() => 1);
      if (body.method === 'seasonal') {
        const prior = fiscalPeriods(plan.fiscalYear - 1, scope.settings.fiscalYearStartMonth);
        const rows = (await this.actuals(tx, workspaceId, prior[0]!.periodStart, prior[11]!.periodEnd, {}, false)).filter((r) => r.accountId === body.accountId);
        const pattern = prior.map((p) => Math.max(0, rows.filter((r) => r.period === p.periodStart).reduce((s, r) => s + r.amount, 0)));
        if (pattern.some((v) => v > 0)) weights = pattern;
      }
      const sum = weights.reduce((s, w) => s + w, 0);
      const total = money(body.total);
      const amounts = weights.map((w) => money((total * w) / sum));
      amounts[11] = money(amounts[11]! + total - amounts.reduce((s, a) => s + a, 0));
      const segments = { departmentId: body.departmentId ?? null, locationId: body.locationId ?? null, projectId: body.projectId ?? null, classId: body.classId ?? null };
      const cells = months.map((m, i) => ({ accountId: body.accountId, period: m, amount: amounts[i]!, ...segments }));
      await this.assertCells(tx, workspaceId, plan, cells);
      await this.writeCells(tx, id, workspaceId, actor.userId, cells);
      await this.audit(tx, scope, id, 'spread', { accountId: body.accountId, total, method: body.method }, plan.name);
      return { id, amounts };
    });
  }

  async adjust(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof adjustBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      this.assertEditable(plan);
      const p = new Params([id, 1 + body.pct / 100]);
      const where = ['l.plan_id = $1'];
      if (body.accountType) where.push(`a.account_type = ${p.add(body.accountType)}`);
      if (body.accountIds?.length) where.push(`l.account_id = ANY(${p.add(body.accountIds)}::uuid[])`);
      if (body.fromPeriod) where.push(`l.period_start >= ${p.add(body.fromPeriod)}::date`);
      const rows = await tx.query(
        `UPDATE fin_plan_lines l SET amount = round(l.amount * $2, 2), updated_by = ${p.add(actor.userId)}, updated_at = now()
           FROM fin_accounts a WHERE a.id = l.account_id AND ${where.join(' AND ')} RETURNING l.id`,
        p.values,
      );
      await tx.query(`DELETE FROM fin_plan_lines WHERE plan_id = $1 AND amount = 0`, [id]);
      await this.audit(tx, scope, id, 'adjusted', { ...body, lines: rows.length }, plan.name);
      return { id, adjusted: rows.length };
    });
  }

  /** Rolls a forecast forward: months up to `actualsThrough` are replaced by posted actuals. */
  async refreshForecast(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof forecastBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      if (plan.kind !== 'forecast') throw new DomainError('FIN_NOT_FORECAST', 'Only forecasts take actuals; budgets stay as approved');
      this.assertEditable(plan);
      if (body.actualsThrough < plan.periodStart) throw new DomainError('FIN_PLAN_PERIOD', 'That date is before the forecast year starts');
      const through = body.actualsThrough > plan.periodEnd ? plan.periodEnd : body.actualsThrough;
      const lastMonth = monthOf(through);
      const rows = await this.actuals(tx, workspaceId, plan.periodStart, through);
      await tx.query(`DELETE FROM fin_plan_lines WHERE plan_id = $1 AND period_start <= $2::date`, [id, lastMonth]);
      const cells: Cell[] = rows.map((r) => ({ accountId: r.accountId, period: r.period, amount: r.amount, departmentId: r.departmentId, locationId: r.locationId, projectId: r.projectId, classId: r.classId, note: 'Actual' }));
      await this.writeCells(tx, id, workspaceId, actor.userId, cells);
      await tx.query(`UPDATE fin_plans SET actuals_through = $2, updated_at = now() WHERE id = $1`, [id, through]);
      await this.audit(tx, scope, id, 'forecast_refreshed', { actualsThrough: through, cells: cells.length }, plan.name);
      return { id, actualsThrough: through, cells: cells.length };
    });
  }

  // ---- lifecycle

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      this.assertEditable(plan);
      const [totals] = await tx.query<{ lines: number; revenue: number; expense: number }>(
        `SELECT count(*)::int AS lines,
                coalesce(sum(l.amount) FILTER (WHERE a.account_type = 'revenue'), 0)::float AS revenue,
                coalesce(sum(l.amount) FILTER (WHERE a.account_type = 'expense'), 0)::float AS expense
           FROM fin_plan_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE l.plan_id = $1`,
        [id],
      );
      if (!totals?.lines) throw new DomainError('FIN_PLAN_EMPTY', 'Add some amounts before submitting the plan');
      if (!this.approvals) {
        this.requireLevel(scope, AccessLevel.UPDATE, 'Approving plans needs edit access to planning');
        await this.decide(tx, id, 'approved', actor.userId);
        await this.audit(tx, scope, id, 'approved', {}, plan.name);
        return { id, status: 'approved' };
      }
      const result = await this.approvals.submit(tx, {
        organizationId: scope.organizationId,
        workspaceId,
        entityType: PLAN_APPROVAL_TYPE,
        entityId: id,
        entityRef: plan.name,
        title: `${plan.kind === 'budget' ? 'Budget' : 'Forecast'}: ${plan.name} (FY ${plan.fiscalYear})`,
        amount: money(totals.expense),
        currency: plan.currency,
        context: { kind: plan.kind, scenario: plan.scenario, fiscalYear: plan.fiscalYear, revenue: totals.revenue, expense: totals.expense, netIncome: money(totals.revenue - totals.expense) },
        requestedBy: actor.userId,
        requesterEmployeeId: scope.selfEmployeeId,
        actionUrl: `/org/${scope.organizationId}/w/${workspaceId}/finance/planning?open=${id}`,
      });
      const status = await tx.query<{ status: string }>(`SELECT status FROM fin_plans WHERE id = $1`, [id]);
      if (result.status === 'pending') {
        await tx.query(`UPDATE fin_plans SET status = 'submitted', approval_request_id = $2, updated_at = now() WHERE id = $1`, [id, result.requestId]);
      }
      await this.audit(tx, scope, id, 'submitted', { requestId: result.requestId }, plan.name);
      return { id, status: result.status === 'pending' ? 'submitted' : (status[0]?.status ?? 'approved') };
    });
  }

  private async decide(tx: SqlExecutor, id: string, outcome: ApprovalOutcome, actorId: string | null, requestId: string | null = null) {
    const status = outcome === 'approved' ? 'approved' : outcome === 'rejected' ? 'rejected' : 'draft';
    await tx.query(
      `UPDATE fin_plans SET status = $2, approval_request_id = coalesce($4, approval_request_id),
              approved_by = CASE WHEN $2 = 'approved' THEN $3::uuid ELSE NULL END,
              approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE NULL END, updated_at = now()
        WHERE id = $1`,
      [id, status, actorId, requestId],
    );
  }

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null) => {
    await this.decide(tx, request.entityId, outcome, actorId, request.id);
    await audit(tx, {
      organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId },
      entity: 'fin_plan', entityId: request.entityId, entityRef: request.entityRef, action: outcome, data: { requestId: request.id },
    });
  };

  async lock(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['approved'], 'locked', 'locked');
  }

  async archive(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft', 'rejected', 'approved', 'locked'], 'archived', 'archived');
  }

  private async transition(actor: Actor, workspaceId: string, id: string, from: string[], to: string, action: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      if (!from.includes(plan.status)) throw new DomainError('FIN_PLAN_STATUS', `A ${plan.status} plan cannot be ${action}`);
      await tx.query(`UPDATE fin_plans SET status = $2, is_primary = CASE WHEN $2 = 'archived' THEN false ELSE is_primary END, updated_at = now() WHERE id = $1`, [id, to]);
      await this.audit(tx, scope, id, action, {}, plan.name);
      return { id, status: to };
    });
  }

  /** Marks the plan of record for its year and kind — the default comparison in variance reports. */
  async makePrimary(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      if (!['approved', 'locked'].includes(plan.status)) throw new DomainError('FIN_PLAN_STATUS', 'Only approved plans can be the plan of record');
      await tx.query(`UPDATE fin_plans SET is_primary = false, updated_at = now() WHERE workspace_id = $1 AND fiscal_year = $2 AND kind = $3 AND is_primary`, [workspaceId, plan.fiscalYear, plan.kind]);
      await tx.query(`UPDATE fin_plans SET is_primary = true, updated_at = now() WHERE id = $1`, [id]);
      await this.audit(tx, scope, id, 'made_primary', {}, plan.name);
      return { id };
    });
  }

  async newVersion(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const source = await this.plan(tx, workspaceId, id);
      const root = source.name.replace(/ v\d+$/, '');
      const siblings = await tx.query<{ name: string; version: number }>(
        `SELECT name, version FROM fin_plans WHERE workspace_id = $1 AND (lower(name) = lower($2) OR lower(name) LIKE lower($2) || ' v%')`,
        [workspaceId, root],
      );
      const max = Math.max(
        source.version,
        ...siblings.map((p) => Math.max(p.version, Number(/ v(\d+)$/.exec(p.name)?.[1] ?? 1))),
      );
      const version = max + 1;
      const name = `${root} v${version}`;
      await this.assertNameFree(tx, workspaceId, name, null);
      const newId = randomUUID();
      await tx.query(
        `INSERT INTO fin_plans (id, organization_id, workspace_id, name, kind, scenario, fiscal_year, period_start, period_end, currency, version, source_plan_id, actuals_through, notes, created_by)
         SELECT $1, organization_id, workspace_id, $2, kind, scenario, fiscal_year, period_start, period_end, currency, $3, id, actuals_through, notes, $4
           FROM fin_plans WHERE id = $5`,
        [newId, name, version, actor.userId, id],
      );
      const target = await this.plan(tx, workspaceId, newId);
      await this.copyLines(tx, source, target, actor.userId, 0);
      await this.audit(tx, scope, newId, 'versioned', { from: id, version }, name);
      return { id: newId, name, version };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.planning);
      const plan = await this.plan(tx, workspaceId, id, true);
      if (plan.isPrimary || !['draft', 'rejected', 'archived'].includes(plan.status)) {
        throw new DomainError('FIN_PLAN_STATUS', 'Only drafts, rejected and archived plans can be deleted; archive an approved plan instead');
      }
      const children = await tx.query(`SELECT 1 FROM fin_plans WHERE source_plan_id = $1 LIMIT 1`, [id]);
      if (children.length) await tx.query(`UPDATE fin_plans SET source_plan_id = NULL WHERE source_plan_id = $1`, [id]);
      await tx.query(`DELETE FROM fin_plans WHERE id = $1`, [id]);
      await this.audit(tx, scope, id, 'deleted', {}, plan.name);
      return { id };
    });
  }

  // ---- analysis

  private async resolvePlan(tx: SqlExecutor, scope: FinanceScope, query: { planId?: string | undefined; fiscalYear?: number | undefined }): Promise<PlanRow | null> {
    if (query.planId) return this.plan(tx, scope.workspaceId, query.planId);
    const year = query.fiscalYear ?? fiscalYearOf(todayIso(), scope.settings.fiscalYearStartMonth);
    const rows = await tx.query<PlanRow>(
      `${PLAN_SELECT} WHERE p.workspace_id = $1 AND p.fiscal_year = $2 AND p.status <> 'archived'
        ORDER BY (p.kind = 'budget') DESC, p.is_primary DESC, (p.status IN ('approved','locked')) DESC, p.updated_at DESC LIMIT 1`,
      [scope.workspaceId, year],
    );
    return rows[0] ?? null;
  }

  /** Budget vs actual for a plan's months, grouped by account or a segment, with a latest estimate. */
  async variance(actor: Actor, workspaceId: string, query: z.infer<typeof varianceQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.variance);
      const plan = await this.resolvePlan(tx, scope, query);
      if (!plan) return { plan: null, currency: scope.settings.baseCurrency, months: [], rows: [], series: [], summary: null, spendControls: [] };
      const months = this.months(plan);
      const from = query.from && months.includes(query.from) ? query.from : months[0]!;
      const to = query.to && months.includes(query.to) && query.to >= from ? query.to : months[11]!;
      const inRange = months.filter((m) => m >= from && m <= to);
      const endDate = fiscalPeriods(plan.fiscalYear, scope.settings.fiscalYearStartMonth).find((p) => p.periodStart === to)?.periodEnd ?? to;
      const filters = { departmentId: query.departmentId, locationId: query.locationId, projectId: query.projectId, classId: query.classId };

      const p = new Params([plan.id, from, to]);
      const where = ['l.plan_id = $1', 'l.period_start >= $2::date', 'l.period_start <= $3::date', `a.account_type IN ('revenue','expense')`];
      for (const [key, column] of [['departmentId', 'department_id'], ['locationId', 'location_id'], ['projectId', 'project_id'], ['classId', 'class_id']] as const) {
        if (filters[key]) where.push(`l.${column} = ${p.add(filters[key])}`);
      }
      const planned = await tx.query<ActualRow>(
        `SELECT l.account_id AS "accountId", a.account_type AS "accountType", l.period_start::text AS period,
                l.department_id AS "departmentId", l.location_id AS "locationId", l.project_id AS "projectId", l.class_id AS "classId", l.amount::float AS amount
           FROM fin_plan_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE ${where.join(' AND ')}`,
        p.values,
      );
      const actual = await this.actuals(tx, workspaceId, from, endDate, filters);

      const groupColumn = { account: 'accountId', department: 'departmentId', location: 'locationId', project: 'projectId', class: 'classId' } as const;
      const field = groupColumn[query.groupBy];
      const keyOf = (r: ActualRow) => `${r.accountType}|${(r[field] as string | null) ?? 'none'}`;
      const groups = new Map<string, { key: string; id: string | null; accountType: string; plan: number; actual: number }>();
      const add = (r: ActualRow, kind: 'plan' | 'actual') => {
        const key = keyOf(r);
        const g = groups.get(key) ?? { key, id: (r[field] as string | null) ?? null, accountType: r.accountType, plan: 0, actual: 0 };
        g[kind] += r.amount;
        groups.set(key, g);
      };
      planned.forEach((r) => add(r, 'plan'));
      actual.forEach((r) => add(r, 'actual'));

      const names = await this.names(tx, query.groupBy, [...new Set([...groups.values()].map((g) => g.id).filter((v): v is string => !!v))]);
      const rows = [...groups.values()]
        .map((g) => {
          const planAmount = money(g.plan);
          const actualAmount = money(g.actual);
          const variance = money(actualAmount - planAmount);
          return {
            key: g.key,
            id: g.id,
            code: g.id ? (names.get(g.id)?.code ?? null) : null,
            name: g.id ? (names.get(g.id)?.name ?? 'Unknown') : query.groupBy === 'account' ? 'Unknown' : `No ${query.groupBy}`,
            accountType: g.accountType,
            plan: planAmount,
            actual: actualAmount,
            variance,
            variancePct: planAmount === 0 ? null : Math.round((variance / Math.abs(planAmount)) * 1000) / 10,
            favorable: g.accountType === 'revenue' ? variance >= 0 : variance <= 0,
          };
        })
        .filter((r) => r.plan !== 0 || r.actual !== 0)
        .sort((a, b) => a.accountType.localeCompare(b.accountType) || (a.code ?? a.name).localeCompare(b.code ?? b.name));

      const cutoff = monthOf(todayIso());
      const sumBy = (list: ActualRow[], type: string, m: string) => list.filter((r) => r.accountType === type && r.period === m).reduce((s, r) => s + r.amount, 0);
      const series = inRange.map((m, i) => {
        const pr = money(sumBy(planned, 'revenue', m));
        const pe = money(sumBy(planned, 'expense', m));
        const ar = money(sumBy(actual, 'revenue', m));
        const ae = money(sumBy(actual, 'expense', m));
        const closed = m <= cutoff;
        return {
          period: m,
          label: fiscalPeriods(plan.fiscalYear, scope.settings.fiscalYearStartMonth)[months.indexOf(m)]?.name ?? m,
          index: i,
          planRevenue: pr, planExpense: pe, planNet: money(pr - pe),
          actualRevenue: ar, actualExpense: ae, actualNet: money(ar - ae),
          estimateNet: closed ? money(ar - ae) : money(pr - pe),
          hasActuals: closed,
        };
      });
      const total = (k: 'planRevenue' | 'planExpense' | 'planNet' | 'actualRevenue' | 'actualExpense' | 'actualNet' | 'estimateNet') => money(series.reduce((s, x) => s + x[k], 0));
      const spendControls = await tx.query(
        `SELECT b.id, b.code, b.name, b.currency, b.allocated::float AS allocated, b.committed::float AS committed, b.spent::float AS spent,
                (b.allocated - b.reserved - b.committed - b.spent)::float AS available, dep.name AS "departmentName", b.status
           FROM scm_budgets b LEFT JOIN cfg_options dep ON dep.id = b.department_id
          WHERE b.workspace_id = $1 AND b.deleted_at IS NULL AND b.period_start <= $3::date AND b.period_end >= $2::date
          ORDER BY b.code LIMIT 50`,
        [workspaceId, from, endDate],
      );

      return {
        plan: { id: plan.id, name: plan.name, kind: plan.kind, scenario: plan.scenario, fiscalYear: plan.fiscalYear, status: plan.status, isPrimary: plan.isPrimary },
        currency: scope.settings.baseCurrency,
        from,
        to,
        groupBy: query.groupBy,
        months: months.map((m, i) => ({ period: m, label: fiscalPeriods(plan.fiscalYear, scope.settings.fiscalYearStartMonth)[i]?.name ?? m })),
        rows,
        series,
        summary: {
          planRevenue: total('planRevenue'),
          actualRevenue: total('actualRevenue'),
          planExpense: total('planExpense'),
          actualExpense: total('actualExpense'),
          planNet: total('planNet'),
          actualNet: total('actualNet'),
          netVariance: money(total('actualNet') - total('planNet')),
          latestEstimate: total('estimateNet'),
          fullYearPlanNet: money(
            (await tx.query<{ n: number }>(
              `SELECT coalesce(sum(CASE WHEN a.account_type = 'revenue' THEN l.amount ELSE -l.amount END), 0)::float AS n
                 FROM fin_plan_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE l.plan_id = $1 AND a.account_type IN ('revenue','expense')`,
              [plan.id],
            ))[0]?.n ?? 0,
          ),
        },
        spendControls,
      };
    });
  }

  private async names(tx: SqlExecutor, groupBy: string, ids: string[]): Promise<Map<string, { code: string | null; name: string }>> {
    if (!ids.length) return new Map();
    const sql = {
      account: `SELECT id, code, name FROM fin_accounts WHERE id = ANY($1::uuid[])`,
      department: `SELECT id, NULL AS code, name FROM cfg_options WHERE id = ANY($1::uuid[])`,
      location: `SELECT id, NULL AS code, name FROM peo_locations WHERE id = ANY($1::uuid[])`,
      project: `SELECT id, NULL AS code, name FROM prj_projects WHERE id = ANY($1::uuid[])`,
      class: `SELECT id, code, name FROM fin_classes WHERE id = ANY($1::uuid[])`,
    }[groupBy as 'account'];
    const rows = await tx.query<{ id: string; code: string | null; name: string }>(sql, [ids]);
    return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
  }

  /** Scenarios side by side: monthly net income per plan and annual amounts per account. */
  async compare(actor: Actor, workspaceId: string, query: z.infer<typeof compareQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.variance);
      const plans = await tx.query<PlanRow>(`${PLAN_SELECT} WHERE p.workspace_id = $1 AND p.id = ANY($2::uuid[]) ORDER BY p.fiscal_year, p.name`, [workspaceId, query.planIds]);
      if (plans.length !== query.planIds.length) throw new NotFoundError('Plan', query.planIds.find((id) => !plans.some((p) => p.id === id)) ?? '');
      const lines = await tx.query<{ planId: string; accountId: string; code: string; name: string; accountType: string; period: string; amount: number }>(
        `SELECT l.plan_id AS "planId", l.account_id AS "accountId", a.code, a.name, a.account_type AS "accountType", l.period_start::text AS period, sum(l.amount)::float AS amount
           FROM fin_plan_lines l JOIN fin_accounts a ON a.id = l.account_id
          WHERE l.plan_id = ANY($1::uuid[]) AND a.account_type IN ('revenue','expense')
          GROUP BY 1, 2, 3, 4, 5, 6`,
        [query.planIds],
      );
      const signed = (l: { accountType: string; amount: number }) => (l.accountType === 'revenue' ? l.amount : -l.amount);
      const series = Array.from({ length: 12 }, (_, i) => {
        const point: Record<string, number | string> = { index: i + 1 };
        for (const plan of plans) {
          const m = this.months(plan)[i]!;
          point[plan.id] = money(lines.filter((l) => l.planId === plan.id && l.period === m).reduce((s, l) => s + signed(l), 0));
        }
        return point;
      });
      const accounts = new Map<string, { accountId: string; code: string; name: string; accountType: string; plans: Record<string, number> }>();
      for (const l of lines) {
        const row = accounts.get(l.accountId) ?? { accountId: l.accountId, code: l.code, name: l.name, accountType: l.accountType, plans: {} };
        row.plans[l.planId] = money((row.plans[l.planId] ?? 0) + l.amount);
        accounts.set(l.accountId, row);
      }
      const labels = fiscalPeriods(plans[0]!.fiscalYear, scope.settings.fiscalYearStartMonth).map((p) => p.name.slice(0, 3));
      return {
        currency: scope.settings.baseCurrency,
        monthLabels: labels,
        plans: plans.map((plan) => {
          const own = lines.filter((l) => l.planId === plan.id);
          const revenue = money(own.filter((l) => l.accountType === 'revenue').reduce((s, l) => s + l.amount, 0));
          const expense = money(own.filter((l) => l.accountType === 'expense').reduce((s, l) => s + l.amount, 0));
          return { id: plan.id, name: plan.name, kind: plan.kind, scenario: plan.scenario, fiscalYear: plan.fiscalYear, status: plan.status, revenue, expense, netIncome: money(revenue - expense) };
        }),
        series,
        accounts: [...accounts.values()].sort((a, b) => a.accountType.localeCompare(b.accountType) || a.code.localeCompare(b.code)),
      };
    });
  }
}
