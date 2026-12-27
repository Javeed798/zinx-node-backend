import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

type ListFilter = {
  status?: string;
  q?: string;
  from?: string;
  to?: string;
  employeeIds?: readonly string[] | null;
  employeeId?: string;
  category?: string;
  planId?: string;
  pendingOnly?: boolean;
};

function employeeFilter(alias: string, filter: ListFilter, params: unknown[]): string {
  if (filter.employeeId) {
    params.push(filter.employeeId);
    return ` AND ${alias}.employee_id = $${params.length}`;
  }
  if (filter.employeeIds !== undefined && filter.employeeIds !== null) {
    if (filter.employeeIds.length === 0) return ' AND false';
    params.push(filter.employeeIds);
    return ` AND ${alias}.employee_id = ANY($${params.length}::uuid[])`;
  }
  return '';
}

export type CompensationRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  effectiveDate: string;
  basePay: string;
  currency: string;
  payFrequency: string;
  bonusTargetPct: string | null;
  equityNotes: string | null;
  changeReason: string;
  status: string;
  approvedBy: string | null;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const COMP_SELECT = `
  SELECT c.id, c.workspace_id AS "workspaceId", c.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         to_char(c.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
         c.base_pay::text AS "basePay", c.currency, c.pay_frequency AS "payFrequency",
         c.bonus_target_pct::text AS "bonusTargetPct", c.equity_notes AS "equityNotes",
         c.change_reason AS "changeReason", c.status,
         c.approved_by AS "approvedBy", c.approved_at AS "approvedAt",
         c.created_by AS "createdBy", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
    FROM peo_compensation_records c
    JOIN peo_employees e ON e.id = c.employee_id AND e.deleted_at IS NULL`;

export class CompensationRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<CompensationRow | null> {
    const rows = await sql.query<CompensationRow>(
      `${COMP_SELECT} WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND c.status = $${params.length}`;
    }
    if (filter.pendingOnly) {
      where += ` AND c.status = 'pending'`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (e.first_name ILIKE $${params.length} OR e.last_name ILIKE $${params.length} OR c.change_reason ILIKE $${params.length})`;
    }
    if (filter.from) {
      params.push(filter.from);
      where += ` AND c.effective_date >= $${params.length}::date`;
    }
    if (filter.to) {
      params.push(filter.to);
      where += ` AND c.effective_date <= $${params.length}::date`;
    }
    where += employeeFilter('c', filter, params);
    const items = await sql.query<CompensationRow>(
      `${COMP_SELECT} ${where} ORDER BY c.effective_date DESC, c.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_compensation_records c
         JOIN peo_employees e ON e.id = c.employee_id ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (employeeIds !== null) {
      if (employeeIds.length === 0) return { total: 0, pending: 0, active: 0, draft: 0 };
      params.push(employeeIds);
      extra = ` AND employee_id = ANY($${params.length}::uuid[])`;
    }
    const rows = await sql.query<{ total: string; pending: string; active: string; draft: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'pending')::text AS pending,
              count(*) FILTER (WHERE status = 'active')::text AS active,
              count(*) FILTER (WHERE status = 'draft')::text AS draft
         FROM peo_compensation_records WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      pending: Number(row?.pending ?? 0),
      active: Number(row?.active ?? 0),
      draft: Number(row?.draft ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count FROM peo_compensation_records
        WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`,
      [workspaceId],
    );
    return rows.map((r) => ({ status: r.status, count: Number(r.count) }));
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: ListFilter) {
    return (await this.list(sql, workspaceId, filter, 5000, 0)).items;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    createdBy: string,
    input: Record<string, unknown>,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_compensation_records (
         id, workspace_id, employee_id, effective_date, base_pay, currency, pay_frequency,
         bonus_target_pct, equity_notes, change_reason, created_by
       ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.effectiveDate,
        input.basePay,
        input.currency ?? 'USD',
        input.payFrequency ?? 'monthly',
        input.bonusTargetPct ?? null,
        input.equityNotes ?? null,
        input.changeReason,
        createdBy,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      effectiveDate: 'effective_date',
      basePay: 'base_pay',
      currency: 'currency',
      payFrequency: 'pay_frequency',
      bonusTargetPct: 'bonus_target_pct',
      equityNotes: 'equity_notes',
      changeReason: 'change_reason',
      status: 'status',
      approvedBy: 'approved_by',
      approvedAt: 'approved_at',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}${key === 'effectiveDate' ? '::date' : ''}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_compensation_records SET ${sets.join(', ')}
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }
}

export type PayrollRunRow = {
  id: string;
  workspaceId: string;
  label: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  totalGross: string;
  totalNet: string;
  totalEmployer: string;
  journalId: string | null;
  journalNumber: string | null;
  bankFileAt: string | null;
  processedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lineCount: number;
};

export type PayrollLineRow = {
  id: string;
  runId: string;
  employeeId: string;
  employeeName: string;
  grossPay: string;
  deductions: string;
  netPay: string;
  components: Record<string, unknown>;
  createdAt: string;
};

const RUN_SELECT = `
  SELECT r.id, r.workspace_id AS "workspaceId", r.label,
         to_char(r.period_start, 'YYYY-MM-DD') AS "periodStart",
         to_char(r.period_end, 'YYYY-MM-DD') AS "periodEnd",
         r.status, r.total_gross::text AS "totalGross", r.total_net::text AS "totalNet",
         r.total_employer::text AS "totalEmployer",
         r.processed_at AS "processedAt", r.created_by AS "createdBy",
         r.created_at AS "createdAt", r.updated_at AS "updatedAt",
         r.journal_id AS "journalId", r.journal_number AS "journalNumber", r.bank_file_at AS "bankFileAt",
         (SELECT count(*)::int FROM peo_payroll_lines l WHERE l.run_id = r.id) AS "lineCount"
    FROM peo_payroll_runs r`;

export class PayrollRepository {
  async findRun(sql: SqlExecutor, workspaceId: string, id: string): Promise<PayrollRunRow | null> {
    const rows = await sql.query<PayrollRunRow>(
      `${RUN_SELECT} WHERE r.workspace_id = $1 AND r.id = $2 AND r.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listRuns(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE r.workspace_id = $1 AND r.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND r.status = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND r.label ILIKE $${params.length}`;
    }
    if (filter.from) {
      params.push(filter.from);
      where += ` AND r.period_end >= $${params.length}::date`;
    }
    if (filter.to) {
      params.push(filter.to);
      where += ` AND r.period_start <= $${params.length}::date`;
    }
    const items = await sql.query<PayrollRunRow>(
      `${RUN_SELECT} ${where} ORDER BY r.period_start DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_payroll_runs r ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ total: string; draft: string; posted: string; processing: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'draft')::text AS draft,
              count(*) FILTER (WHERE status = 'posted')::text AS posted,
              count(*) FILTER (WHERE status = 'processing')::text AS processing
         FROM peo_payroll_runs WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      draft: Number(row?.draft ?? 0),
      posted: Number(row?.posted ?? 0),
      processing: Number(row?.processing ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ month: string; gross: string; net: string }>(
      `SELECT to_char(period_start, 'YYYY-MM') AS month,
              coalesce(sum(total_gross),0)::text AS gross,
              coalesce(sum(total_net),0)::text AS net
         FROM peo_payroll_runs
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'posted'
        GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
      [workspaceId],
    );
    return rows.map((r) => ({ month: r.month, gross: Number(r.gross), net: Number(r.net) }));
  }

  async insertRun(sql: SqlExecutor, id: string, workspaceId: string, createdBy: string, input: Record<string, unknown>) {
    await sql.query(
      `INSERT INTO peo_payroll_runs (id, workspace_id, label, period_start, period_end, created_by)
       VALUES ($1,$2,$3,$4::date,$5::date,$6)`,
      [id, workspaceId, input.label, input.periodStart, input.periodEnd, createdBy],
    );
  }

  async updateRun(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      label: 'label',
      periodStart: 'period_start',
      periodEnd: 'period_end',
      status: 'status',
      totalGross: 'total_gross',
      totalNet: 'total_net',
      processedAt: 'processed_at',
      totalEmployer: 'total_employer',
      journalId: 'journal_id',
      journalNumber: 'journal_number',
      bankFileAt: 'bank_file_at',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}${key === 'periodStart' || key === 'periodEnd' ? '::date' : ''}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_payroll_runs SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async recalcRunTotals(sql: SqlExecutor, runId: string): Promise<void> {
    await sql.query(
      `UPDATE peo_payroll_runs r SET
         total_gross = coalesce((SELECT sum(gross_pay) FROM peo_payroll_lines WHERE run_id = r.id), 0),
         total_net = coalesce((SELECT sum(net_pay) FROM peo_payroll_lines WHERE run_id = r.id), 0),
         total_employer = coalesce((
           SELECT sum(coalesce((l.components->'employer'->>'total')::numeric, 0))
             FROM peo_payroll_lines l WHERE l.run_id = r.id
         ), 0),
         updated_at = now()
       WHERE r.id = $1`,
      [runId],
    );
  }

  async listLines(sql: SqlExecutor, runId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [runId];
    let where = `WHERE l.run_id = $1`;
    if (employeeIds !== null) {
      if (employeeIds.length === 0) return [];
      params.push(employeeIds);
      where += ` AND l.employee_id = ANY($${params.length}::uuid[])`;
    }
    return sql.query<PayrollLineRow>(
      `SELECT l.id, l.run_id AS "runId", l.employee_id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              l.gross_pay::text AS "grossPay", l.deductions::text AS "deductions",
              l.net_pay::text AS "netPay", l.components, l.created_at AS "createdAt"
         FROM peo_payroll_lines l
         JOIN peo_employees e ON e.id = l.employee_id
        ${where} ORDER BY e.last_name, e.first_name`,
      params,
    );
  }

  async findLine(sql: SqlExecutor, lineId: string): Promise<PayrollLineRow | null> {
    const rows = await sql.query<PayrollLineRow>(
      `SELECT l.id, l.run_id AS "runId", l.employee_id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              l.gross_pay::text AS "grossPay", l.deductions::text AS "deductions",
              l.net_pay::text AS "netPay", l.components, l.created_at AS "createdAt"
         FROM peo_payroll_lines l
         JOIN peo_employees e ON e.id = l.employee_id
        WHERE l.id = $1`,
      [lineId],
    );
    return rows[0] ?? null;
  }

  async insertLine(sql: SqlExecutor, id: string, runId: string, input: Record<string, unknown>) {
    const gross = Number(input.grossPay ?? 0);
    const deductions = Number(input.deductions ?? 0);
    const net = input.netPay !== undefined ? Number(input.netPay) : gross - deductions;
    await sql.query(
      `INSERT INTO peo_payroll_lines (id, run_id, employee_id, gross_pay, deductions, net_pay, components)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [id, runId, input.employeeId, gross, deductions, net, JSON.stringify(input.components ?? {})],
    );
  }

  async updateLine(sql: SqlExecutor, lineId: string, patch: Record<string, unknown>): Promise<boolean> {
    const existing = await this.findLine(sql, lineId);
    if (existing === null) return false;
    const gross = patch.grossPay !== undefined ? Number(patch.grossPay) : Number(existing.grossPay);
    const deductions = patch.deductions !== undefined ? Number(patch.deductions) : Number(existing.deductions);
    const net = patch.netPay !== undefined ? Number(patch.netPay) : gross - deductions;
    const components = patch.components ?? existing.components;
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_payroll_lines SET gross_pay = $2, deductions = $3, net_pay = $4, components = $5::jsonb
        WHERE id = $1 RETURNING id`,
      [lineId, gross, deductions, net, JSON.stringify(components)],
    );
    return rows.length > 0;
  }
}

export type BenefitPlanRow = {
  id: string;
  workspaceId: string;
  name: string;
  kind: string;
  provider: string | null;
  description: string | null;
  isActive: boolean;
  employeePremium: string;
  employerPremium: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  enrollmentCount: number;
};

export type BenefitEnrollmentRow = {
  id: string;
  workspaceId: string;
  planId: string;
  planName: string;
  employeeId: string;
  employeeName: string;
  coverageLevel: string;
  status: string;
  enrolledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export class BenefitRepository {
  async findPlan(sql: SqlExecutor, workspaceId: string, id: string): Promise<BenefitPlanRow | null> {
    const rows = await sql.query<BenefitPlanRow>(
      `SELECT p.id, p.workspace_id AS "workspaceId", p.name, p.kind, p.provider, p.description,
              p.is_active AS "isActive", p.employee_premium::text AS "employeePremium",
              p.employer_premium::text AS "employerPremium", p.created_by AS "createdBy",
              p.created_at AS "createdAt", p.updated_at AS "updatedAt",
              (SELECT count(*)::int FROM peo_benefit_enrollments e WHERE e.plan_id = p.id AND e.deleted_at IS NULL) AS "enrollmentCount"
         FROM peo_benefit_plans p
        WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listPlans(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE p.workspace_id = $1 AND p.deleted_at IS NULL`;
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (p.name ILIKE $${params.length} OR p.provider ILIKE $${params.length})`;
    }
    const items = await sql.query<BenefitPlanRow>(
      `SELECT p.id, p.workspace_id AS "workspaceId", p.name, p.kind, p.provider, p.description,
              p.is_active AS "isActive", p.employee_premium::text AS "employeePremium",
              p.employer_premium::text AS "employerPremium", p.created_by AS "createdBy",
              p.created_at AS "createdAt", p.updated_at AS "updatedAt",
              (SELECT count(*)::int FROM peo_benefit_enrollments e WHERE e.plan_id = p.id AND e.deleted_at IS NULL) AS "enrollmentCount"
         FROM peo_benefit_plans p ${where}
        ORDER BY p.is_active DESC, p.name LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_benefit_plans p ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ plans: string; activePlans: string; enrollments: string; pending: string }>(
      `SELECT (SELECT count(*) FROM peo_benefit_plans WHERE workspace_id = $1 AND deleted_at IS NULL)::text AS plans,
              (SELECT count(*) FROM peo_benefit_plans WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active)::text AS "activePlans",
              (SELECT count(*) FROM peo_benefit_enrollments WHERE workspace_id = $1 AND deleted_at IS NULL)::text AS enrollments,
              (SELECT count(*) FROM peo_benefit_enrollments WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'pending')::text AS pending`,
      [workspaceId],
    );
    const row = rows[0];
    return {
      plans: Number(row?.plans ?? 0),
      activePlans: Number(row?.activePlans ?? 0),
      enrollments: Number(row?.enrollments ?? 0),
      pendingEnrollments: Number(row?.pending ?? 0),
    };
  }

  async insertPlan(sql: SqlExecutor, id: string, workspaceId: string, createdBy: string, input: Record<string, unknown>) {
    await sql.query(
      `INSERT INTO peo_benefit_plans (id, workspace_id, name, kind, provider, description, is_active, employee_premium, employer_premium, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        workspaceId,
        input.name,
        input.kind ?? 'health',
        input.provider ?? null,
        input.description ?? null,
        input.isActive ?? true,
        input.employeePremium ?? 0,
        input.employerPremium ?? 0,
        createdBy,
      ],
    );
  }

  async updatePlan(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      name: 'name',
      kind: 'kind',
      provider: 'provider',
      description: 'description',
      isActive: 'is_active',
      employeePremium: 'employee_premium',
      employerPremium: 'employer_premium',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_benefit_plans SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async findEnrollment(sql: SqlExecutor, workspaceId: string, id: string): Promise<BenefitEnrollmentRow | null> {
    const rows = await sql.query<BenefitEnrollmentRow>(
      `SELECT en.id, en.workspace_id AS "workspaceId", en.plan_id AS "planId", p.name AS "planName",
              en.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              en.coverage_level AS "coverageLevel", en.status, en.enrolled_at AS "enrolledAt",
              en.created_at AS "createdAt", en.updated_at AS "updatedAt"
         FROM peo_benefit_enrollments en
         JOIN peo_benefit_plans p ON p.id = en.plan_id
         JOIN peo_employees e ON e.id = en.employee_id
        WHERE en.workspace_id = $1 AND en.id = $2 AND en.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listEnrollments(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE en.workspace_id = $1 AND en.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND en.status = $${params.length}`;
    }
    if (filter.planId) {
      params.push(filter.planId);
      where += ` AND en.plan_id = $${params.length}`;
    }
    where += employeeFilter('en', filter, params);
    const items = await sql.query<BenefitEnrollmentRow>(
      `SELECT en.id, en.workspace_id AS "workspaceId", en.plan_id AS "planId", p.name AS "planName",
              en.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              en.coverage_level AS "coverageLevel", en.status, en.enrolled_at AS "enrolledAt",
              en.created_at AS "createdAt", en.updated_at AS "updatedAt"
         FROM peo_benefit_enrollments en
         JOIN peo_benefit_plans p ON p.id = en.plan_id
         JOIN peo_employees e ON e.id = en.employee_id
        ${where} ORDER BY en.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_benefit_enrollments en ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async insertEnrollment(sql: SqlExecutor, id: string, workspaceId: string, input: Record<string, unknown>) {
    await sql.query(
      `INSERT INTO peo_benefit_enrollments (id, workspace_id, plan_id, employee_id, coverage_level, status)
       VALUES ($1,$2,$3,$4,$5,'pending')`,
      [id, workspaceId, input.planId, input.employeeId, input.coverageLevel ?? 'employee'],
    );
  }

  async updateEnrollment(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      coverageLevel: 'coverage_level',
      status: 'status',
      enrolledAt: 'enrolled_at',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_benefit_enrollments SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ kind: string; count: string }>(
      `SELECT kind, count(*)::text AS count FROM peo_benefit_plans
        WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY kind`,
      [workspaceId],
    );
    return rows.map((r) => ({ kind: r.kind, count: Number(r.count) }));
  }
}

export type ExpenseRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  category: string;
  amount: string;
  currency: string;
  expenseDate: string;
  description: string;
  receiptRef: string | null;
  status: string;
  submittedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
};

const EXPENSE_SELECT = `
  SELECT x.id, x.workspace_id AS "workspaceId", x.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         x.category, x.amount::text AS amount, x.currency,
         to_char(x.expense_date, 'YYYY-MM-DD') AS "expenseDate",
         x.description, x.receipt_ref AS "receiptRef", x.status,
         x.submitted_at AS "submittedAt", x.reviewed_by AS "reviewedBy",
         x.reviewed_at AS "reviewedAt", x.review_note AS "reviewNote",
         x.created_at AS "createdAt", x.updated_at AS "updatedAt"
    FROM peo_expenses x
    JOIN peo_employees e ON e.id = x.employee_id AND e.deleted_at IS NULL`;

export class ExpenseRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ExpenseRow | null> {
    const rows = await sql.query<ExpenseRow>(
      `${EXPENSE_SELECT} WHERE x.workspace_id = $1 AND x.id = $2 AND x.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE x.workspace_id = $1 AND x.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND x.status = $${params.length}`;
    }
    if (filter.category) {
      params.push(filter.category);
      where += ` AND x.category = $${params.length}`;
    }
    if (filter.pendingOnly) {
      where += ` AND x.status = 'submitted'`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (x.description ILIKE $${params.length} OR x.category ILIKE $${params.length})`;
    }
    if (filter.from) {
      params.push(filter.from);
      where += ` AND x.expense_date >= $${params.length}::date`;
    }
    if (filter.to) {
      params.push(filter.to);
      where += ` AND x.expense_date <= $${params.length}::date`;
    }
    where += employeeFilter('x', filter, params);
    const items = await sql.query<ExpenseRow>(
      `${EXPENSE_SELECT} ${where} ORDER BY x.expense_date DESC, x.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_expenses x ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (employeeIds !== null) {
      if (employeeIds.length === 0) return { total: 0, draft: 0, submitted: 0, approved: 0, reimbursed: 0 };
      params.push(employeeIds);
      extra = ` AND employee_id = ANY($${params.length}::uuid[])`;
    }
    const rows = await sql.query<{ total: string; draft: string; submitted: string; approved: string; reimbursed: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'draft')::text AS draft,
              count(*) FILTER (WHERE status = 'submitted')::text AS submitted,
              count(*) FILTER (WHERE status = 'approved')::text AS approved,
              count(*) FILTER (WHERE status = 'reimbursed')::text AS reimbursed
         FROM peo_expenses WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      draft: Number(row?.draft ?? 0),
      submitted: Number(row?.submitted ?? 0),
      approved: Number(row?.approved ?? 0),
      reimbursed: Number(row?.reimbursed ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ category: string; total: string }>(
      `SELECT category, coalesce(sum(amount),0)::text AS total FROM peo_expenses
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('approved','reimbursed')
        GROUP BY category ORDER BY sum(amount) DESC`,
      [workspaceId],
    );
    return rows.map((r) => ({ category: r.category, total: Number(r.total) }));
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: ListFilter) {
    return (await this.list(sql, workspaceId, filter, 5000, 0)).items;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, input: Record<string, unknown>) {
    await sql.query(
      `INSERT INTO peo_expenses (id, workspace_id, employee_id, category, amount, currency, expense_date, description, receipt_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.category,
        input.amount,
        input.currency ?? 'USD',
        input.expenseDate,
        input.description,
        input.receiptRef ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      category: 'category',
      amount: 'amount',
      currency: 'currency',
      expenseDate: 'expense_date',
      description: 'description',
      receiptRef: 'receipt_ref',
      status: 'status',
      submittedAt: 'submitted_at',
      reviewedBy: 'reviewed_by',
      reviewedAt: 'reviewed_at',
      reviewNote: 'review_note',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}${key === 'expenseDate' ? '::date' : ''}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_expenses SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }
}
