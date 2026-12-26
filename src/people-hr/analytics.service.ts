import type { z } from 'zod';

import type { Actor } from '../types/actor.js';
import { HR_SLUGS, EMPLOYEE_NAME, hrScope, newId, one, requireHr, type HrDeps } from './kit.js';
import type { analyticsQuery, budgetBody, budgetQuery } from './schemas.js';

const ANNUAL_PAY_SQL = `(CASE c.pay_frequency WHEN 'weekly' THEN 52 WHEN 'biweekly' THEN 26 WHEN 'annual' THEN 1 ELSE 12 END) * c.base_pay`;

/** Workforce analytics (attrition, tenure, span of control) and headcount budget vs actual. */
export class WorkforceAnalyticsService {
  constructor(private readonly deps: HrDeps) {}

  async workforce(actor: Actor, workspaceId: string, query: z.infer<typeof analyticsQuery>) {
    return this.deps.sql.read(async (tx) => {
      await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.workforce);
      const months = await tx.query<{ month: string; headcount: number; hires: number; leavers: number; attritionPct: number | null }>(
        `WITH m AS (
           SELECT generate_series(date_trunc('month', current_date) - make_interval(months => $2 - 1), date_trunc('month', current_date), interval '1 month')::date AS start
         ), e AS (
           SELECT join_date, CASE WHEN status IN ('terminated','inactive') THEN coalesce(leave_date, updated_at::date) END AS left_on
             FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL
         )
         SELECT to_char(m.start, 'YYYY-MM') AS month,
                count(*) FILTER (WHERE e.join_date <= (m.start + interval '1 month - 1 day')::date AND (e.left_on IS NULL OR e.left_on > (m.start + interval '1 month - 1 day')::date))::int AS headcount,
                count(*) FILTER (WHERE e.join_date >= m.start AND e.join_date < m.start + interval '1 month')::int AS hires,
                count(*) FILTER (WHERE e.left_on >= m.start AND e.left_on < m.start + interval '1 month')::int AS leavers,
                round(100.0 * count(*) FILTER (WHERE e.left_on >= m.start AND e.left_on < m.start + interval '1 month')
                      / nullif((count(*) FILTER (WHERE e.join_date < m.start AND (e.left_on IS NULL OR e.left_on >= m.start))
                              + count(*) FILTER (WHERE e.join_date <= (m.start + interval '1 month - 1 day')::date AND (e.left_on IS NULL OR e.left_on > (m.start + interval '1 month - 1 day')::date))) / 2.0, 0), 2)::float AS "attritionPct"
           FROM m CROSS JOIN e GROUP BY m.start ORDER BY m.start`,
        [workspaceId, query.months],
      );
      const [totals] = await tx.query<Record<string, number | null>>(
        `WITH e AS (
           SELECT id, join_date, CASE WHEN status IN ('terminated','inactive') THEN coalesce(leave_date, updated_at::date) END AS left_on
             FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL
         )
         SELECT count(*) FILTER (WHERE left_on IS NULL)::int AS active,
                count(*) FILTER (WHERE left_on >= current_date - interval '12 months')::int AS "leavers12m",
                count(*) FILTER (WHERE join_date >= current_date - interval '12 months')::int AS "hires12m",
                round(100.0 * count(*) FILTER (WHERE left_on >= current_date - interval '12 months')
                      / nullif(count(*) FILTER (WHERE left_on IS NULL OR left_on >= current_date - interval '12 months'), 0), 1)::float AS "attrition12mPct",
                count(*) FILTER (WHERE left_on >= current_date - interval '12 months' AND left_on - join_date < 365)::int AS "earlyLeavers12m",
                round(avg((left_on - join_date) / 30.44) FILTER (WHERE left_on >= current_date - interval '12 months'), 1)::float AS "avgTenureAtExitMonths",
                round(avg((current_date - join_date) / 30.44) FILTER (WHERE left_on IS NULL), 1)::float AS "avgTenureMonths"
           FROM e`,
        [workspaceId],
      );
      const departments = await tx.query(
        `WITH e AS (
           SELECT department_id, join_date, CASE WHEN status IN ('terminated','inactive') THEN coalesce(leave_date, updated_at::date) END AS left_on
             FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL
         )
         SELECT coalesce(d.name, 'No department') AS department, e.department_id AS "departmentId",
                count(*) FILTER (WHERE e.left_on IS NULL)::int AS headcount,
                count(*) FILTER (WHERE e.left_on >= current_date - interval '12 months')::int AS leavers,
                round(100.0 * count(*) FILTER (WHERE e.left_on >= current_date - interval '12 months')
                      / nullif(count(*) FILTER (WHERE e.left_on IS NULL OR e.left_on >= current_date - interval '12 months'), 0), 1)::float AS "attritionPct",
                round(avg((current_date - e.join_date) / 30.44) FILTER (WHERE e.left_on IS NULL), 1)::float AS "avgTenureMonths"
           FROM e LEFT JOIN cfg_options d ON d.id = e.department_id
          GROUP BY e.department_id, d.name ORDER BY headcount DESC`,
        [workspaceId],
      );
      const tenure = await tx.query(
        `SELECT bucket, count(*)::int AS count FROM (
           SELECT CASE WHEN current_date - join_date < 182 THEN '< 6 months'
                       WHEN current_date - join_date < 365 THEN '6–12 months'
                       WHEN current_date - join_date < 730 THEN '1–2 years'
                       WHEN current_date - join_date < 1826 THEN '2–5 years'
                       ELSE '5+ years' END AS bucket,
                  CASE WHEN current_date - join_date < 182 THEN 1 WHEN current_date - join_date < 365 THEN 2
                       WHEN current_date - join_date < 730 THEN 3 WHEN current_date - join_date < 1826 THEN 4 ELSE 5 END AS ord
             FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active','on_leave','pending')
         ) t GROUP BY bucket, ord ORDER BY ord`,
        [workspaceId],
      );
      const exitTypes = await tx.query(
        `SELECT coalesce(x.exit_type, 'not recorded') AS "exitType", count(*)::int AS count
           FROM peo_employees e
           LEFT JOIN LATERAL (SELECT exit_type FROM peo_exit_interviews WHERE employee_id = e.id AND status = 'completed' ORDER BY completed_at DESC LIMIT 1) x ON true
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('terminated','inactive')
            AND coalesce(e.leave_date, e.updated_at::date) >= current_date - interval '12 months'
          GROUP BY 1 ORDER BY count DESC`,
        [workspaceId],
      );
      const reasons = await tx.query(
        `SELECT primary_reason AS reason, count(*)::int AS count FROM peo_exit_interviews
          WHERE workspace_id = $1 AND status = 'completed' AND completed_at >= now() - interval '12 months'
          GROUP BY primary_reason ORDER BY count DESC`,
        [workspaceId],
      );
      return { months, totals, departments, tenure, exitTypes, reasons };
    });
  }

  async spanOfControl(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.workforce);
      const managers = await tx.query<{ employeeId: string; employeeName: string; jobTitle: string | null; department: string | null; directReports: number; totalOrg: number }>(
        `WITH RECURSIVE active AS (
           SELECT id, manager_id FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active','on_leave','pending')
         ), tree AS (
           SELECT id AS root, id, 0 AS depth FROM active
           UNION ALL
           SELECT t.root, a.id, t.depth + 1 FROM tree t JOIN active a ON a.manager_id = t.id WHERE t.depth < 30
         )
         SELECT m.id AS "employeeId", ${EMPLOYEE_NAME('m')} AS "employeeName", m.job_title AS "jobTitle", d.name AS department,
                (SELECT count(*)::int FROM active a WHERE a.manager_id = m.id) AS "directReports",
                (SELECT count(*)::int - 1 FROM tree t WHERE t.root = m.id) AS "totalOrg"
           FROM peo_employees m LEFT JOIN cfg_options d ON d.id = m.department_id
          WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM active a WHERE a.manager_id = m.id)
          ORDER BY "directReports" DESC`,
        [workspaceId],
      );
      const [shape] = await tx.query<{ people: number; individualContributors: number; layers: number; noManager: number }>(
        `WITH RECURSIVE active AS (
           SELECT id, manager_id FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active','on_leave','pending')
         ), depth AS (
           SELECT id, 1 AS level FROM active WHERE manager_id IS NULL OR manager_id NOT IN (SELECT id FROM active)
           UNION ALL
           SELECT a.id, d.level + 1 FROM active a JOIN depth d ON a.manager_id = d.id WHERE d.level < 30
         )
         SELECT (SELECT count(*)::int FROM active) AS people,
                (SELECT count(*)::int FROM active a WHERE NOT EXISTS (SELECT 1 FROM active b WHERE b.manager_id = a.id)) AS "individualContributors",
                coalesce((SELECT max(level)::int FROM depth), 0) AS layers,
                (SELECT count(*)::int FROM active WHERE manager_id IS NULL) AS "noManager"`,
        [workspaceId],
      );
      const buckets = [
        { label: '1 report', min: 1, max: 1 },
        { label: '2–4', min: 2, max: 4 },
        { label: '5–8', min: 5, max: 8 },
        { label: '9–12', min: 9, max: 12 },
        { label: '13+', min: 13, max: Infinity },
      ].map((b) => ({ label: b.label, count: managers.filter((m) => m.directReports >= b.min && m.directReports <= b.max).length }));
      const spans = managers.map((m) => m.directReports);
      return {
        managers,
        buckets,
        shape: {
          ...shape,
          managers: managers.length,
          avgSpan: spans.length ? Math.round((10 * spans.reduce((a, b) => a + b, 0)) / spans.length) / 10 : null,
          wide: managers.filter((m) => m.directReports > 12).length,
          narrow: managers.filter((m) => m.directReports === 1).length,
        },
      };
    });
  }

  // --- Headcount budget ------------------------------------------------------------------------------
  async budgets(actor: Actor, workspaceId: string, query: z.infer<typeof budgetQuery>) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.budgets), 'Headcount budgets are limited to HR');
      const fiscalYear = query.fiscalYear ?? new Date().getUTCFullYear();
      const rows = await tx.query<{
        departmentId: string | null;
        department: string;
        budgetId: string | null;
        budgetHeadcount: number | null;
        budgetCost: number | null;
        currency: string | null;
        notes: string | null;
        actualHeadcount: number;
        actualCost: number;
        plannedHeadcount: number | null;
        joiningSoon: number;
      }>(
        `WITH depts AS (
           SELECT DISTINCT department_id FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL
           UNION SELECT department_id FROM peo_headcount_budgets WHERE workspace_id = $1 AND fiscal_year = $2
         ), actual AS (
           SELECT e.department_id,
                  count(*) FILTER (WHERE e.status IN ('active','on_leave'))::int AS headcount,
                  count(*) FILTER (WHERE e.status = 'pending' OR e.join_date > current_date)::int AS joining,
                  coalesce(sum(coalesce(${ANNUAL_PAY_SQL}, e.salary)) FILTER (WHERE e.status IN ('active','on_leave')), 0)::float AS cost
             FROM peo_employees e
             LEFT JOIN LATERAL (
               SELECT base_pay, pay_frequency FROM peo_compensation_records
                WHERE employee_id = e.id AND deleted_at IS NULL AND status IN ('active','approved') AND effective_date <= current_date
                ORDER BY effective_date DESC LIMIT 1) c ON true
            WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
            GROUP BY e.department_id
         ), planned AS (
           SELECT department_id, sum(target_headcount)::int AS target FROM peo_manpower_plans
            WHERE workspace_id = $1 AND deleted_at IS NULL AND fiscal_year::text = $2::text GROUP BY department_id
         )
         SELECT d.department_id AS "departmentId", coalesce(o.name, 'No department') AS department,
                b.id AS "budgetId", b.budget_headcount AS "budgetHeadcount", b.budget_cost::float AS "budgetCost", b.currency, b.notes,
                coalesce(a.headcount, 0) AS "actualHeadcount", coalesce(a.cost, 0) AS "actualCost", p.target AS "plannedHeadcount",
                coalesce(a.joining, 0) AS "joiningSoon"
           FROM depts d
           LEFT JOIN cfg_options o ON o.id = d.department_id
           LEFT JOIN peo_headcount_budgets b ON b.workspace_id = $1 AND b.fiscal_year = $2 AND b.department_id IS NOT DISTINCT FROM d.department_id
           LEFT JOIN actual a ON a.department_id IS NOT DISTINCT FROM d.department_id
           LEFT JOIN planned p ON p.department_id IS NOT DISTINCT FROM d.department_id
          ORDER BY department`,
        [workspaceId, fiscalYear],
      );
      const items = rows.map((r) => ({
        ...r,
        headcountVariance: r.budgetHeadcount === null ? null : r.actualHeadcount + r.joiningSoon - r.budgetHeadcount,
        costVariance: r.budgetCost === null || r.budgetCost === 0 ? null : Math.round(r.actualCost - r.budgetCost),
        status:
          r.budgetHeadcount === null
            ? 'unbudgeted'
            : r.actualHeadcount + r.joiningSoon > r.budgetHeadcount
              ? 'over'
              : r.actualHeadcount + r.joiningSoon === r.budgetHeadcount
                ? 'on_budget'
                : 'open_roles',
      }));
      const sum = (key: 'budgetHeadcount' | 'actualHeadcount' | 'budgetCost' | 'actualCost' | 'joiningSoon') =>
        items.reduce((s, r) => s + (r[key] ?? 0), 0);
      return {
        fiscalYear,
        items,
        totals: {
          budgetHeadcount: sum('budgetHeadcount'),
          actualHeadcount: sum('actualHeadcount'),
          joiningSoon: sum('joiningSoon'),
          budgetCost: sum('budgetCost'),
          actualCost: Math.round(sum('actualCost')),
          openRoles: items.reduce((s, r) => s + Math.max(0, -(r.headcountVariance ?? 0)), 0),
        },
      };
    });
  }

  async saveBudget(actor: Actor, workspaceId: string, input: z.infer<typeof budgetBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.budgets);
      requireHr(scope);
      if (input.departmentId) {
        await one(
          tx,
          `SELECT id FROM cfg_options WHERE id = $1 AND kind = 'department' AND deleted_at IS NULL AND (organization_id IS NULL OR organization_id = $2)`,
          [input.departmentId, scope.organizationId],
          'Department',
          input.departmentId,
        );
      }
      const [existing] = await tx.query<{ id: string }>(
        `SELECT id FROM peo_headcount_budgets WHERE workspace_id = $1 AND fiscal_year = $2 AND department_id IS NOT DISTINCT FROM $3::uuid`,
        [workspaceId, input.fiscalYear, input.departmentId ?? null],
      );
      if (existing) {
        await tx.query(
          `UPDATE peo_headcount_budgets SET budget_headcount = $2, budget_cost = $3, currency = $4, notes = $5, updated_at = now() WHERE id = $1`,
          [existing.id, input.budgetHeadcount, input.budgetCost, input.currency, input.notes ?? null],
        );
        return { id: existing.id };
      }
      const id = newId();
      await tx.query(
        `INSERT INTO peo_headcount_budgets (id, workspace_id, department_id, fiscal_year, budget_headcount, budget_cost, currency, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, workspaceId, input.departmentId ?? null, input.fiscalYear, input.budgetHeadcount, input.budgetCost, input.currency, input.notes ?? null, actor.userId],
      );
      return { id };
    });
  }

  async deleteBudget(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.budgets));
      await tx.query(`DELETE FROM peo_headcount_budgets WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    });
  }
}
