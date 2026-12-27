import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { ISO_DATE, priceLine, SLS_PREFIXES, SLS_SLUGS, totals } from '../sales/common.js';
import type { SupplyAccess, SupplyScope } from '../supply/access.js';
import { addDaysIso, contains, money, nextNumber, pageFrom, Params, todayIso } from '../supply/common.js';
import { pageItems } from '../services/work-page.js';
import { auditOf } from '../supply/context.js';
import type { Actor } from '../types/actor.js';

export const PA_SLUG = 'work.project-accounting';
const INVOICE_SLUG = SLS_SLUGS.invoices;

export const BILLING_MODELS = ['non_billable', 'time_and_materials', 'fixed_fee'] as const;
export const BUDGET_CATEGORIES = ['labor', 'materials', 'subcontract', 'travel', 'expenses', 'other'] as const;
export const COST_CATEGORIES = ['materials', 'subcontract', 'travel', 'expenses', 'other'] as const;

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const date = z.string().regex(ISO_DATE);
const rate = z.coerce.number().min(0).max(1e7).nullable().optional();

export const portfolioQuery = z.object({
  q: z.string().trim().max(200).optional(),
  model: z.enum([...BILLING_MODELS, 'all']).optional(),
  view: z.enum(['all', 'over_budget', 'unbilled', 'at_risk']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const settingsBody = z.object({
  billingModel: z.enum(BILLING_MODELS),
  companyId: z.string().uuid().nullable().optional(),
  defaultBillRate: rate,
  defaultCostRate: rate,
  budgetHours: z.coerce.number().min(0).max(1e7).nullable().optional(),
  fixedFee: z.coerce.number().min(0).max(1e12).nullable().optional(),
  taxRate: z.coerce.number().min(0).max(100).default(0),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).default(30),
  notes: text(4000),
  budget: z
    .array(z.object({ category: z.enum(BUDGET_CATEGORIES), description: text(300), amount: z.coerce.number().min(0).max(1e12) }))
    .max(50)
    .optional(),
});
export const ratesBody = z.object({
  rates: z.array(z.object({ userId: z.string().uuid(), billRate: rate, costRate: rate })).max(300),
});
export const costBody = z.object({
  costDate: date,
  category: z.enum(COST_CATEGORIES),
  description: z.string().trim().min(1).max(500),
  vendor: text(200),
  amount: z.coerce.number().gt(0).max(1e12),
  billable: z.boolean().default(false),
  markupPct: z.coerce.number().min(0).max(500).default(0),
});
export const costPatch = costBody.partial();
export const projectInvoiceBody = z.object({
  entryIds: z.array(z.string().uuid()).max(2000).optional(),
  costIds: z.array(z.string().uuid()).max(500).optional(),
  fee: z.object({ amount: z.coerce.number().gt(0).max(1e12), description: z.string().trim().min(1).max(300) }).optional(),
  groupBy: z.enum(['person', 'task', 'entry']).default('person'),
  issuedOn: date.optional(),
  dueOn: date.nullable().optional(),
  notes: text(4000),
  draft: z.boolean().default(false),
});

type Scope = SupplyScope;
type Financials = {
  billingModel: (typeof BILLING_MODELS)[number];
  companyId: string | null;
  defaultBillRate: number | null;
  defaultCostRate: number | null;
  budgetHours: number | null;
  fixedFee: number | null;
  taxRate: number;
  paymentTermsDays: number;
};

const BILLED = (type: 'time' | 'cost', id: string) => `EXISTS (SELECT 1 FROM prj_billing_items b JOIN crm_invoices v ON v.id = b.invoice_id
  WHERE b.source_type = '${type}' AND b.source_id = ${id} AND v.status <> 'void' AND v.deleted_at IS NULL)`;
const LIVE_ITEM = `EXISTS (SELECT 1 FROM crm_invoices v WHERE v.id = b.invoice_id AND v.status <> 'void' AND v.deleted_at IS NULL)`;
const USER_NAME = (u: string) => `nullif(trim(concat_ws(' ', ${u}.first_name, ${u}.last_name)), '')`;

/**
 * Time entries on a project with the rates that apply: an entry's own hourly rate wins, then the
 * person's project rate, then the project default. Only approved and submitted sheets count.
 */
const TIME_JOINS = `peo_timesheet_entries e
  JOIN peo_timesheets t ON t.id = e.timesheet_id
  JOIN peo_employees emp ON emp.id = e.employee_id
  LEFT JOIN prj_financials f ON f.project_id = e.project_id
  LEFT JOIN prj_rates r ON r.project_id = e.project_id AND r.user_id = emp.user_id`;
const TIME_FROM = `${TIME_JOINS} WHERE t.status IN ('approved','submitted')`;
const BILL_RATE = `coalesce(e.hourly_rate, r.bill_rate, f.default_bill_rate, 0)`;
const COST_RATE = `coalesce(r.cost_rate, f.default_cost_rate, 0)`;
const HOURS = `(e.minutes / 60.0)`;

/** Per-project rollup: budget, actual cost, earned revenue, billed and unbilled. `$1` is the workspace. */
const ROLLUP = `
  SELECT p.id, p.name, p.code, st.code AS "statusCode", st.name AS "statusName", p.owner_user_id AS "ownerId", ${USER_NAME('ou')} AS "ownerName",
         p.start_on::text AS "startOn", p.due_on::text AS "dueOn",
         coalesce(f.billing_model, 'non_billable') AS "billingModel", f.company_id AS "companyId", c.name AS "customerName",
         f.budget_hours::float AS "budgetHours", f.fixed_fee::float AS "fixedFee",
         coalesce(bl.total, p.budget_amount, 0)::float AS budget, (bl.total IS NOT NULL OR p.budget_amount IS NOT NULL) AS "hasBudget",
         coalesce(tm.hours, 0)::float AS hours, coalesce(tm.pending_hours, 0)::float AS "pendingHours",
         coalesce(tm.labor_cost, 0)::float AS "laborCost", coalesce(tm.billable_value, 0)::float AS "billableTime",
         coalesce(tm.unbilled_value, 0)::float AS "unbilledTime", coalesce(tm.unbilled_hours, 0)::float AS "unbilledHours",
         coalesce(co.total, 0)::float AS "directCost", coalesce(co.billable_value, 0)::float AS "billableCosts",
         coalesce(co.unbilled_value, 0)::float AS "unbilledCosts",
         coalesce(bi.billed, 0)::float AS billed, coalesce(bi.fee_billed, 0)::float AS "feeBilled", coalesce(bi.invoices, 0)::int AS invoices
    FROM prj_projects p
    JOIN cfg_options st ON st.id = p.status_id
    LEFT JOIN core_users ou ON ou.id = p.owner_user_id
    LEFT JOIN prj_financials f ON f.project_id = p.id
    LEFT JOIN crm_companies c ON c.id = f.company_id
    LEFT JOIN LATERAL (SELECT sum(amount) AS total FROM prj_budget_lines WHERE project_id = p.id HAVING count(*) > 0) bl ON true
    LEFT JOIN LATERAL (
      SELECT sum(${HOURS}) FILTER (WHERE t.status = 'approved') AS hours,
             sum(${HOURS}) FILTER (WHERE t.status = 'submitted') AS pending_hours,
             sum(${HOURS} * ${COST_RATE}) FILTER (WHERE t.status = 'approved') AS labor_cost,
             sum(${HOURS} * ${BILL_RATE}) FILTER (WHERE t.status = 'approved' AND e.billable) AS billable_value,
             sum(${HOURS} * ${BILL_RATE}) FILTER (WHERE t.status = 'approved' AND e.billable AND NOT ${BILLED('time', 'e.id')}) AS unbilled_value,
             sum(${HOURS}) FILTER (WHERE t.status = 'approved' AND e.billable AND NOT ${BILLED('time', 'e.id')}) AS unbilled_hours
        FROM ${TIME_FROM} AND e.project_id = p.id
    ) tm ON true
    LEFT JOIN LATERAL (
      SELECT sum(x.amount) AS total,
             sum(x.amount * (1 + x.markup_pct / 100)) FILTER (WHERE x.billable) AS billable_value,
             sum(x.amount * (1 + x.markup_pct / 100)) FILTER (WHERE x.billable AND NOT ${BILLED('cost', 'x.id')}) AS unbilled_value
        FROM prj_costs x WHERE x.project_id = p.id AND x.deleted_at IS NULL
    ) co ON true
    LEFT JOIN LATERAL (
      SELECT sum(b.amount) AS billed, sum(b.amount) FILTER (WHERE b.source_type = 'fee') AS fee_billed, count(DISTINCT b.invoice_id) AS invoices
        FROM prj_billing_items b WHERE b.project_id = p.id AND ${LIVE_ITEM}
    ) bi ON true`;

type RollupRow = {
  id: string; name: string; code: string; statusCode: string; statusName: string; ownerId: string; ownerName: string | null; startOn: string | null; dueOn: string | null;
  billingModel: Financials['billingModel']; companyId: string | null; customerName: string | null; budgetHours: number | null; fixedFee: number | null;
  budget: number; hasBudget: boolean; hours: number; pendingHours: number; laborCost: number; billableTime: number; unbilledTime: number; unbilledHours: number;
  directCost: number; billableCosts: number; unbilledCosts: number; billed: number; feeBilled: number; invoices: number;
};

/** Derived figures. Fixed-fee revenue is recognised cost-to-cost against budget; T&M earns its billable value. */
function derive(r: RollupRow) {
  const cost = money(r.laborCost + r.directCost);
  const burn = r.budget > 0 ? cost / r.budget : null;
  let earned = 0;
  if (r.billingModel === 'time_and_materials') earned = money(r.billableTime + r.billableCosts);
  else if (r.billingModel === 'fixed_fee') {
    const fee = r.fixedFee ?? 0;
    earned = r.budget > 0 ? money(Math.min(fee, fee * (cost / r.budget))) : money(r.feeBilled);
  }
  const margin = r.billingModel === 'non_billable' ? null : money(earned - cost);
  const unbilled = r.billingModel === 'non_billable' ? 0 : r.billingModel === 'fixed_fee' ? money(Math.max((r.fixedFee ?? 0) - r.feeBilled, 0) + r.unbilledCosts) : money(r.unbilledTime + r.unbilledCosts);
  const hoursBurn = r.budgetHours && r.budgetHours > 0 ? r.hours / r.budgetHours : null;
  const risk = (burn !== null && burn > 1) || (hoursBurn !== null && hoursBurn > 1) ? 'over' : (burn !== null && burn >= 0.85) || (hoursBurn !== null && hoursBurn >= 0.85) ? 'watch' : 'ok';
  return {
    ...r,
    cost,
    remaining: r.hasBudget ? money(r.budget - cost) : null,
    burn: burn === null ? null : Math.round(burn * 1000) / 10,
    hoursBurn: hoursBurn === null ? null : Math.round(hoursBurn * 1000) / 10,
    earned,
    margin,
    marginPct: margin !== null && earned > 0 ? Math.round((margin / earned) * 1000) / 10 : null,
    unbilled,
    risk,
  };
}

/** Project budgets, actual labour and direct costs, profitability, and time-and-materials billing. */
export class ProjectAccountingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.access.scope(tx, actor, workspaceId, PA_SLUG, [PA_SLUG, INVOICE_SLUG]);
  }

  private level(scope: Scope, slug: string) {
    return this.access.level(scope, slug);
  }

  /** Finance (anyone who can read customer invoices) and accounting admins see every project; others only the ones they belong to. */
  private seesAll(scope: Scope) {
    return scope.privileged || this.level(scope, INVOICE_SLUG) >= AccessLevel.READ || this.level(scope, PA_SLUG) >= AccessLevel.DELETE;
  }

  private visibility(scope: Scope, p: Params, alias = 'p') {
    if (this.seesAll(scope)) return 'true';
    const u = p.add(scope.actor.userId);
    return `(${alias}.owner_user_id = ${u}
      OR EXISTS (SELECT 1 FROM prj_members m WHERE m.project_id = ${alias}.id AND m.user_id = ${u})
      OR EXISTS (SELECT 1 FROM wrk_team_projects tp JOIN wrk_team_members tm ON tm.team_id = tp.team_id WHERE tp.project_id = ${alias}.id AND tm.user_id = ${u}))`;
  }

  // ---- portfolio

  async portfolio(actor: Actor, workspaceId: string, query: z.infer<typeof portfolioQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1', 'p.deleted_at IS NULL', `st.code <> 'archived'`, this.visibility(scope, p)];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(p.name ILIKE ${t} OR p.code ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      if (query.model && query.model !== 'all') where.push(`coalesce(f.billing_model, 'non_billable') = ${p.add(query.model)}`);
      const rows = (await tx.query<RollupRow>(`${ROLLUP} WHERE ${where.join(' AND ')} ORDER BY p.name`, p.values)).map(derive);
      const view = query.view ?? 'all';
      const items = rows.filter((r) =>
        view === 'over_budget' ? r.risk === 'over' : view === 'at_risk' ? r.risk !== 'ok' : view === 'unbilled' ? r.unbilled > 0.005 : true,
      );
      const paged = query.page ? pageItems(items, pageFrom(query)) : { items };
      const sum = (f: (r: (typeof rows)[number]) => number) => money(rows.reduce((a, r) => a + f(r), 0));
      return {
        currency: scope.settings.baseCurrency,
        canEdit: this.level(scope, PA_SLUG) >= AccessLevel.UPDATE,
        canBill: this.canBill(scope),
        summary: {
          projects: rows.length,
          budget: sum((r) => r.budget),
          cost: sum((r) => r.cost),
          earned: sum((r) => r.earned),
          billed: sum((r) => r.billed),
          unbilled: sum((r) => r.unbilled),
          margin: sum((r) => r.margin ?? 0),
          overBudget: rows.filter((r) => r.risk === 'over').length,
          hours: sum((r) => r.hours),
        },
        ...paged,
      };
    });
  }

  private canBill(scope: Scope) {
    return this.level(scope, PA_SLUG) >= AccessLevel.UPDATE && this.level(scope, INVOICE_SLUG) >= AccessLevel.WRITE;
  }

  // ---- one project

  async project(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      return this.load(tx, scope, id);
    });
  }

  private async rollup(tx: SqlExecutor, scope: Scope, id: string) {
    const p = new Params([scope.workspaceId, id]);
    const rows = await tx.query<RollupRow>(`${ROLLUP} WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL AND ${this.visibility(scope, p)}`, p.values);
    const row = rows[0];
    if (!row) throw new NotFoundError('Project', id);
    return derive(row);
  }

  private async load(tx: SqlExecutor, scope: Scope, id: string) {
    const summary = await this.rollup(tx, scope, id);
    const [settings] = await tx.query<Financials & { notes: string | null; updatedAt: string | null }>(
      `SELECT billing_model AS "billingModel", company_id AS "companyId", default_bill_rate::float AS "defaultBillRate",
              default_cost_rate::float AS "defaultCostRate", budget_hours::float AS "budgetHours", fixed_fee::float AS "fixedFee",
              tax_rate::float AS "taxRate", payment_terms_days AS "paymentTermsDays", notes, updated_at AS "updatedAt"
         FROM prj_financials WHERE project_id = $1`,
      [id],
    );
    const budget = await tx.query(
      `SELECT id, category, description, amount::float AS amount FROM prj_budget_lines WHERE project_id = $1 ORDER BY position`,
      [id],
    );
    const spentByCategory = await tx.query<{ category: string; amount: number }>(
      `SELECT category, sum(amount)::float AS amount FROM prj_costs WHERE project_id = $1 AND deleted_at IS NULL GROUP BY category`,
      [id],
    );
    const spent: Record<string, number> = Object.fromEntries(spentByCategory.map((r) => [r.category, r.amount]));
    spent.labor = summary.laborCost;

    // Everyone who is on the project or has logged time to it, with their effective rates.
    const people = await tx.query(
      `WITH who AS (
         SELECT m.user_id FROM prj_members m WHERE m.project_id = $1
         UNION SELECT emp.user_id FROM peo_timesheet_entries e JOIN peo_employees emp ON emp.id = e.employee_id
                WHERE e.project_id = $1 AND emp.user_id IS NOT NULL
         UNION SELECT user_id FROM prj_rates WHERE project_id = $1)
       SELECT u.id AS "userId", ${USER_NAME('u')} AS name, u.email, r.bill_rate::float AS "billRate", r.cost_rate::float AS "costRate",
              coalesce(tm.hours, 0)::float AS hours, coalesce(tm.cost, 0)::float AS cost, coalesce(tm.billable, 0)::float AS billable
         FROM who JOIN core_users u ON u.id = who.user_id
         LEFT JOIN prj_rates r ON r.project_id = $1 AND r.user_id = u.id
         LEFT JOIN LATERAL (
           SELECT sum(${HOURS}) AS hours, sum(${HOURS} * ${COST_RATE}) AS cost, sum(${HOURS} * ${BILL_RATE}) FILTER (WHERE e.billable) AS billable
             FROM ${TIME_FROM} AND t.status = 'approved' AND e.project_id = $1 AND emp.user_id = u.id
         ) tm ON true
        ORDER BY coalesce(tm.hours, 0) DESC, 2`,
      [id],
    );
    const costs = await tx.query(
      `SELECT x.id, x.cost_date::text AS "costDate", x.category, x.description, x.vendor, x.amount::float AS amount, x.billable,
              x.markup_pct::float AS "markupPct", round(x.amount * (1 + x.markup_pct / 100), 2)::float AS "billAmount",
              ${BILLED('cost', 'x.id')} AS billed, ${USER_NAME('u')} AS "createdByName", x.created_at AS "createdAt"
         FROM prj_costs x LEFT JOIN core_users u ON u.id = x.created_by
        WHERE x.project_id = $1 AND x.deleted_at IS NULL ORDER BY x.cost_date DESC, x.created_at DESC LIMIT 300`,
      [id],
    );
    const invoices = await tx.query(
      `SELECT v.id, v.invoice_number AS number, v.status, v.amount::float AS amount, v.amount_paid::float AS "amountPaid",
              coalesce(v.issued_on, v.created_at::date)::text AS "issuedOn", v.due_on::text AS "dueOn",
              sum(b.hours)::float AS hours, sum(b.amount)::float AS net
         FROM prj_billing_items b JOIN crm_invoices v ON v.id = b.invoice_id
        WHERE b.project_id = $1 AND v.deleted_at IS NULL
        GROUP BY v.id ORDER BY coalesce(v.issued_on, v.created_at::date) DESC, v.invoice_number DESC`,
      [id],
    );
    const trend = await tx.query(
      `WITH months AS (SELECT generate_series(date_trunc('month', current_date) - interval '11 months', date_trunc('month', current_date), interval '1 month')::date AS m)
       SELECT to_char(months.m, 'YYYY-MM') AS month,
              coalesce((SELECT sum(${HOURS} * ${COST_RATE}) FROM ${TIME_FROM} AND t.status = 'approved' AND e.project_id = $1
                         AND e.entry_date >= months.m AND e.entry_date < months.m + interval '1 month'), 0)::float AS labor,
              coalesce((SELECT sum(x.amount) FROM prj_costs x WHERE x.project_id = $1 AND x.deleted_at IS NULL
                         AND x.cost_date >= months.m AND x.cost_date < months.m + interval '1 month'), 0)::float AS costs,
              coalesce((SELECT sum(b.amount) FROM prj_billing_items b JOIN crm_invoices v ON v.id = b.invoice_id
                         WHERE b.project_id = $1 AND v.status <> 'void' AND v.deleted_at IS NULL
                           AND coalesce(v.issued_on, v.created_at::date) >= months.m
                           AND coalesce(v.issued_on, v.created_at::date) < months.m + interval '1 month'), 0)::float AS billed
         FROM months ORDER BY months.m`,
      [id],
    );
    const level = this.level(scope, PA_SLUG);
    return {
      currency: scope.settings.baseCurrency,
      canEdit: level >= AccessLevel.UPDATE,
      canBill: this.canBill(scope),
      project: summary,
      settings: settings ?? null,
      budget,
      spent,
      people,
      costs,
      invoices,
      trend,
    };
  }

  // ---- settings, budget and rates

  async updateSettings(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof settingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.requireEdit(scope);
      await this.lockProject(tx, scope, id);
      if (body.billingModel !== 'non_billable' && !body.companyId) {
        throw new ValidationError({ companyId: 'Pick the customer this project bills' });
      }
      if (body.billingModel === 'fixed_fee' && !body.fixedFee) throw new ValidationError({ fixedFee: 'Enter the agreed fee' });
      if (body.companyId) {
        const [co] = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.companyId, workspaceId]);
        if (!co) throw new ValidationError({ companyId: 'Unknown customer' });
      }
      await tx.query(
        `INSERT INTO prj_financials (project_id, workspace_id, billing_model, company_id, default_bill_rate, default_cost_rate, budget_hours, fixed_fee,
                                     tax_rate, payment_terms_days, notes, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (project_id) DO UPDATE SET billing_model = EXCLUDED.billing_model, company_id = EXCLUDED.company_id,
           default_bill_rate = EXCLUDED.default_bill_rate, default_cost_rate = EXCLUDED.default_cost_rate, budget_hours = EXCLUDED.budget_hours,
           fixed_fee = EXCLUDED.fixed_fee, tax_rate = EXCLUDED.tax_rate, payment_terms_days = EXCLUDED.payment_terms_days, notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [id, workspaceId, body.billingModel, body.companyId ?? null, body.defaultBillRate ?? null, body.defaultCostRate ?? null, body.budgetHours ?? null,
          body.billingModel === 'fixed_fee' ? (body.fixedFee ?? null) : null, body.taxRate, body.paymentTermsDays, body.notes ?? null, actor.userId],
      );
      if (body.budget) {
        await tx.query(`DELETE FROM prj_budget_lines WHERE project_id = $1`, [id]);
        for (const [i, line] of body.budget.entries()) {
          await tx.query(
            `INSERT INTO prj_budget_lines (id, project_id, workspace_id, category, description, amount, position) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [randomUUID(), id, workspaceId, line.category, line.description ?? null, money(line.amount), i],
          );
        }
        // Keep the headline budget on the project in step with its lines.
        const total = body.budget.length ? money(body.budget.reduce((a, l) => a + l.amount, 0)) : null;
        await tx.query(`UPDATE prj_projects SET budget_amount = $2, updated_at = now() WHERE id = $1`, [id, total]);
      }
      await auditOf(tx, scope, 'prj_financials', id, 'updated', { billingModel: body.billingModel, budgetLines: body.budget?.length });
      return this.load(tx, scope, id);
    });
  }

  async updateRates(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof ratesBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.requireEdit(scope);
      await this.lockProject(tx, scope, id);
      const ids = [...new Set(body.rates.map((r) => r.userId))];
      if (ids.length !== body.rates.length) throw new ValidationError({ rates: 'Each person can only appear once' });
      if (ids.length) {
        const known = await tx.query<{ id: string }>(
          `SELECT user_id AS id FROM core_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
          [workspaceId, ids],
        );
        if (known.length !== ids.length) throw new ValidationError({ rates: 'Everyone must be a member of this workspace' });
      }
      await tx.query(`DELETE FROM prj_rates WHERE project_id = $1`, [id]);
      for (const r of body.rates) {
        if (r.billRate == null && r.costRate == null) continue;
        await tx.query(`INSERT INTO prj_rates (project_id, user_id, bill_rate, cost_rate) VALUES ($1,$2,$3,$4)`, [id, r.userId, r.billRate ?? null, r.costRate ?? null]);
      }
      await auditOf(tx, scope, 'prj_financials', id, 'rates_updated', { people: body.rates.length });
      return this.load(tx, scope, id);
    });
  }

  // ---- direct costs

  async addCost(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof costBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (this.level(scope, PA_SLUG) < AccessLevel.WRITE) throw new AuthorizationError('PA_FORBIDDEN', 'You cannot record project costs');
      await this.lockProject(tx, scope, id);
      const costId = randomUUID();
      await tx.query(
        `INSERT INTO prj_costs (id, organization_id, workspace_id, project_id, cost_date, category, description, vendor, amount, billable, markup_pct, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [costId, scope.organizationId, workspaceId, id, body.costDate, body.category, body.description, body.vendor ?? null, money(body.amount),
          body.billable, body.markupPct, actor.userId],
      );
      await auditOf(tx, scope, 'prj_cost', costId, 'created', { projectId: id, amount: body.amount, billable: body.billable }, body.description);
      return this.load(tx, scope, id);
    });
  }

  async updateCost(actor: Actor, workspaceId: string, id: string, costId: string, body: z.infer<typeof costPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.requireEdit(scope);
      await this.lockProject(tx, scope, id);
      const cost = await this.lockCost(tx, id, costId);
      if (cost.billed) throw new ConflictError('PA_COST_BILLED', 'This cost is on an invoice; void the invoice before changing it');
      await tx.query(
        `UPDATE prj_costs SET cost_date = coalesce($2::date, cost_date), category = coalesce($3, category), description = coalesce($4, description),
                vendor = CASE WHEN $5 THEN $6 ELSE vendor END, amount = coalesce($7, amount), billable = coalesce($8, billable),
                markup_pct = coalesce($9, markup_pct), updated_at = now()
          WHERE id = $1`,
        [costId, body.costDate ?? null, body.category ?? null, body.description ?? null, body.vendor !== undefined, body.vendor ?? null,
          body.amount === undefined ? null : money(body.amount), body.billable ?? null, body.markupPct ?? null],
      );
      await auditOf(tx, scope, 'prj_cost', costId, 'updated', { fields: Object.keys(body) });
      return this.load(tx, scope, id);
    });
  }

  async deleteCost(actor: Actor, workspaceId: string, id: string, costId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.requireEdit(scope);
      await this.lockProject(tx, scope, id);
      const cost = await this.lockCost(tx, id, costId);
      if (cost.billed) throw new ConflictError('PA_COST_BILLED', 'This cost is on an invoice; void the invoice before deleting it');
      await tx.query(`UPDATE prj_costs SET deleted_at = now() WHERE id = $1`, [costId]);
      await auditOf(tx, scope, 'prj_cost', costId, 'deleted', { projectId: id });
      return this.load(tx, scope, id);
    });
  }

  // ---- billing

  /** What is ready to invoice: approved billable time and billable costs not on a live invoice, plus any fixed fee left. */
  async billable(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const summary = await this.rollup(tx, scope, id);
      const entries = await this.unbilledTime(tx, id);
      const costs = await this.unbilledCosts(tx, id);
      return {
        currency: scope.settings.baseCurrency,
        canBill: this.canBill(scope),
        billingModel: summary.billingModel,
        customerName: summary.customerName,
        feeRemaining: summary.billingModel === 'fixed_fee' ? money(Math.max((summary.fixedFee ?? 0) - summary.feeBilled, 0)) : null,
        entries,
        costs,
      };
    });
  }

  private unbilledTime(tx: SqlExecutor, projectId: string, ids?: string[]) {
    return tx.query<{ id: string; entryDate: string; hours: number; rate: number; amount: number; description: string | null; taskName: string | null;
      userId: string | null; personName: string }>(
      `SELECT e.id, e.entry_date::text AS "entryDate", round(${HOURS}, 2)::float AS hours, ${BILL_RATE}::float AS rate,
              round(${HOURS} * ${BILL_RATE}, 2)::float AS amount, e.description, coalesce(tk.name, e.task_name) AS "taskName",
              emp.user_id AS "userId", trim(concat_ws(' ', emp.first_name, emp.last_name)) AS "personName"
         FROM ${TIME_JOINS}
         LEFT JOIN prj_tasks tk ON tk.id = e.task_id
        WHERE t.status = 'approved' AND e.billable AND e.project_id = $1 AND NOT ${BILLED('time', 'e.id')}
              ${ids ? 'AND e.id = ANY($2::uuid[])' : ''}
        ORDER BY e.entry_date, "personName"`,
      ids ? [projectId, ids] : [projectId],
    );
  }

  private unbilledCosts(tx: SqlExecutor, projectId: string, ids?: string[]) {
    return tx.query<{ id: string; costDate: string; category: string; description: string; amount: number; markupPct: number; billAmount: number }>(
      `SELECT x.id, x.cost_date::text AS "costDate", x.category, x.description, x.amount::float AS amount, x.markup_pct::float AS "markupPct",
              round(x.amount * (1 + x.markup_pct / 100), 2)::float AS "billAmount"
         FROM prj_costs x
        WHERE x.project_id = $1 AND x.deleted_at IS NULL AND x.billable AND NOT ${BILLED('cost', 'x.id')}
              ${ids ? 'AND x.id = ANY($2::uuid[])' : ''}
        ORDER BY x.cost_date`,
      ids ? [projectId, ids] : [projectId],
    );
  }

  /**
   * Raises a customer invoice (it appears in Sales billing and posts to the ledger like any other)
   * from unbilled time, billable costs and/or a slice of the fixed fee. Leaving both id lists out
   * bills everything that is ready.
   */
  async invoice(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof projectInvoiceBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (!this.canBill(scope)) throw new AuthorizationError('PA_FORBIDDEN', 'Billing a project needs project accounting and invoicing access');
      const project = await this.lockProject(tx, scope, id);
      const summary = await this.rollup(tx, scope, id);
      const [fin] = await tx.query<Financials>(
        `SELECT billing_model AS "billingModel", company_id AS "companyId", tax_rate::float AS "taxRate", payment_terms_days AS "paymentTermsDays",
                fixed_fee::float AS "fixedFee" FROM prj_financials WHERE project_id = $1`,
        [id],
      );
      if (!fin || fin.billingModel === 'non_billable') throw new ConflictError('PA_NOT_BILLABLE', 'Set this project up as billable first');
      if (!fin.companyId) throw new ConflictError('PA_NO_CUSTOMER', 'This project has no customer to bill');

      const everything = body.entryIds === undefined && body.costIds === undefined && body.fee === undefined;
      const wantTime = fin.billingModel === 'time_and_materials' && (everything || body.entryIds !== undefined);
      const entries = wantTime ? await this.unbilledTime(tx, id, body.entryIds) : [];
      if (body.entryIds && fin.billingModel !== 'time_and_materials') throw new ValidationError({ entryIds: 'Fixed-fee projects bill the fee, not hours' });
      if (body.entryIds && entries.length !== new Set(body.entryIds).size) {
        throw new ConflictError('PA_ENTRY_UNAVAILABLE', 'Some time entries are not approved, not billable, or already billed');
      }
      const costs = everything || body.costIds !== undefined ? await this.unbilledCosts(tx, id, body.costIds) : [];
      if (body.costIds && costs.length !== new Set(body.costIds).size) {
        throw new ConflictError('PA_COST_UNAVAILABLE', 'Some costs are not billable or already billed');
      }
      let fee = body.fee ?? null;
      const feeLeft = money(Math.max((fin.fixedFee ?? 0) - summary.feeBilled, 0));
      if (fee && fin.billingModel !== 'fixed_fee') throw new ValidationError({ fee: 'Only fixed-fee projects bill a fee' });
      if (fee && fee.amount > feeLeft + 0.005) throw new ValidationError({ 'fee.amount': `Only ${feeLeft} of the fee is left to bill` });
      if (!fee && everything && fin.billingModel === 'fixed_fee' && feeLeft > 0) fee = { amount: feeLeft, description: `${project.name} — fixed fee` };

      type Line = { description: string; quantity: number; unitPrice: number; hours: number | null; sources: { type: 'time' | 'cost' | 'fee'; id: string | null; amount: number; hours: number | null; description: string }[] };
      const lines: Line[] = [];
      if (entries.length) {
        const key = (e: (typeof entries)[number]) =>
          body.groupBy === 'entry' ? e.id : body.groupBy === 'task' ? `${e.taskName ?? ''}|${e.rate}` : `${e.userId ?? e.personName}|${e.rate}`;
        const groups = new Map<string, typeof entries>();
        for (const e of entries) groups.set(key(e), [...(groups.get(key(e)) ?? []), e]);
        for (const group of groups.values()) {
          const first = group[0]!;
          const hours = Math.round(group.reduce((a, e) => a + e.hours, 0) * 100) / 100;
          const label =
            body.groupBy === 'entry'
              ? `${first.entryDate} · ${first.personName}${first.taskName ? ` · ${first.taskName}` : ''}${first.description ? ` — ${first.description}` : ''}`
              : body.groupBy === 'task'
                ? `${first.taskName ?? 'General'} — time`
                : `${first.personName} — time`;
          lines.push({
            description: `${project.code} · ${label}`.slice(0, 500),
            quantity: hours,
            unitPrice: first.rate,
            hours,
            sources: group.map((e) => ({ type: 'time', id: e.id, amount: e.amount, hours: e.hours, description: e.description ?? e.taskName ?? 'Time' })),
          });
        }
      }
      for (const c of costs) {
        lines.push({
          description: `${project.code} · ${c.description}${c.markupPct ? ` (+${c.markupPct}%)` : ''}`.slice(0, 500),
          quantity: 1,
          unitPrice: c.billAmount,
          hours: null,
          sources: [{ type: 'cost', id: c.id, amount: c.billAmount, hours: null, description: c.description }],
        });
      }
      if (fee) {
        lines.push({
          description: fee.description,
          quantity: 1,
          unitPrice: money(fee.amount),
          hours: null,
          sources: [{ type: 'fee', id: null, amount: money(fee.amount), hours: null, description: fee.description }],
        });
      }
      const priced = lines.filter((l) => l.quantity > 0).map((l) => ({ ...l, discountPct: 0, taxRate: fin.taxRate }));
      if (!priced.length) throw new ConflictError('PA_NOTHING_TO_BILL', 'Nothing on this project is ready to invoice');
      const t = totals(priced);
      if (t.total <= 0) throw new ConflictError('PA_NOTHING_TO_BILL', 'The selected work has no billable value; set bill rates first');

      const [company] = await tx.query<{ contactId: string | null }>(
        `SELECT (SELECT ct.id FROM crm_contacts ct WHERE ct.company_id = c.id AND ct.deleted_at IS NULL ORDER BY ct.created_at LIMIT 1) AS "contactId"
           FROM crm_companies c WHERE c.id = $1`,
        [fin.companyId],
      );
      const issuedOn = body.issuedOn ?? todayIso();
      const dueOn = body.dueOn === undefined ? addDaysIso(issuedOn, fin.paymentTermsDays) : body.dueOn;
      const invoiceId = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_invoice', { ...SLS_PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO crm_invoices (id, workspace_id, company_id, contact_id, invoice_number, amount, subtotal, tax_total, currency, status,
                                   due_on, notes, owner_user_id, issued_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [invoiceId, workspaceId, fin.companyId, company?.contactId ?? null, number, t.total, t.subtotal, t.tax, scope.settings.baseCurrency,
          body.draft ? 'draft' : 'sent', dueOn, body.notes ?? `Project ${project.code} · ${project.name}`, actor.userId, issuedOn],
      );
      for (const [i, l] of priced.entries()) {
        const amounts = priceLine(l);
        await tx.query(
          `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10)`,
          [randomUUID(), invoiceId, workspaceId, i + 1, l.description, l.quantity, l.unitPrice, l.taxRate, amounts.net, amounts.tax],
        );
        for (const s of l.sources) {
          await tx.query(
            `INSERT INTO prj_billing_items (id, workspace_id, project_id, invoice_id, source_type, source_id, description, hours, amount)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [randomUUID(), workspaceId, id, invoiceId, s.type, s.id, s.description.slice(0, 500), s.hours, money(s.amount)],
          );
        }
      }
      await auditOf(tx, scope, 'sls_invoice', invoiceId, body.draft ? 'drafted' : 'issued',
        { projectId: id, total: t.total, entries: entries.length, costs: costs.length, fee: fee?.amount ?? 0 }, number);
      return { invoiceId, number, total: t.total, project: await this.rollup(tx, scope, id) };
    });
  }

  async customers(actor: Actor, workspaceId: string, q: string | undefined) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const p = new Params([workspaceId]);
      const filter = q ? `AND c.name ILIKE ${p.add(contains(q))}` : '';
      return tx.query(
        `SELECT c.id, c.name FROM crm_companies c WHERE c.workspace_id = $1 AND c.deleted_at IS NULL ${filter} ORDER BY c.name LIMIT 50`,
        p.values,
      );
    });
  }

  // ---- helpers

  private requireEdit(scope: Scope) {
    if (this.level(scope, PA_SLUG) < AccessLevel.UPDATE) throw new AuthorizationError('PA_FORBIDDEN', 'You cannot change project finances');
  }

  private async lockProject(tx: SqlExecutor, scope: Scope, id: string) {
    const p = new Params([scope.workspaceId, id]);
    const rows = await tx.query<{ id: string; name: string; code: string }>(
      `SELECT p.id, p.name, p.code FROM prj_projects p
        WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL AND ${this.visibility(scope, p)} FOR UPDATE OF p`,
      p.values,
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Project', id);
    return row;
  }

  private async lockCost(tx: SqlExecutor, projectId: string, costId: string) {
    const rows = await tx.query<{ id: string; billed: boolean }>(
      `SELECT x.id, ${BILLED('cost', 'x.id')} AS billed FROM prj_costs x WHERE x.id = $1 AND x.project_id = $2 AND x.deleted_at IS NULL FOR UPDATE OF x`,
      [costId, projectId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Project cost', costId);
    return row;
  }
}
