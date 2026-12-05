import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type AccrualRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  leaveTypeId: string;
  leaveTypeName: string;
  days: number;
  accrualDate: string;
  periodKey: string | null;
  runId: string | null;
  policyId: string | null;
  policyName: string | null;
  description: string | null;
  createdAt: Date;
};

export type AccrualRunRow = {
  id: string;
  frequency: 'monthly' | 'quarterly' | 'yearly';
  periodKey: string;
  triggeredBy: 'manual' | 'scheduler';
  startedByName: string | null;
  employeesProcessed: number;
  creditsCreated: number;
  daysCredited: number;
  createdAt: Date;
};

export type CarryforwardStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type CarryforwardRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  managerId: string | null;
  leaveTypeId: string;
  leaveTypeName: string;
  fromYear: number;
  toYear: number;
  requestedDays: number;
  days: number;
  status: CarryforwardStatus;
  isAutomatic: boolean;
  note: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  createdAt: Date;
};

const CARRY_SELECT = `
  SELECT c.id, c.workspace_id AS "workspaceId", c.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.manager_id AS "managerId",
         c.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName",
         c.from_year AS "fromYear", c.to_year AS "toYear",
         c.requested_days::float8 AS "requestedDays", c.days::float8 AS days,
         c.status, c.is_automatic AS "isAutomatic", c.note,
         NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "decidedByName",
         c.decided_at AS "decidedAt", c.created_at AS "createdAt"
    FROM peo_leave_carryforwards c
    JOIN peo_employees e ON e.id = c.employee_id
    JOIN peo_leave_types t ON t.id = c.leave_type_id
    LEFT JOIN core_users u ON u.id = c.decided_by`;

export class LeaveAccrualRepository {
  async createRun(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      frequency: string;
      periodKey: string;
      triggeredBy: 'manual' | 'scheduler';
      startedBy: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_leave_accrual_runs (id, workspace_id, frequency, period_key, triggered_by, started_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, input.workspaceId, input.frequency, input.periodKey, input.triggeredBy, input.startedBy],
    );
    return id;
  }

  async finishRun(
    sql: SqlExecutor,
    id: string,
    totals: { employees: number; credits: number; days: number },
  ): Promise<void> {
    if (totals.credits === 0) {
      await sql.query(`DELETE FROM peo_leave_accrual_runs WHERE id = $1`, [id]);
      return;
    }
    await sql.query(
      `UPDATE peo_leave_accrual_runs
          SET employees_processed = $2, credits_created = $3, days_credited = $4
        WHERE id = $1`,
      [id, totals.employees, totals.credits, totals.days],
    );
  }

  /** Inserts one credit; returns its id, or null when the period was already credited. */
  async insertAccrual(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      runId: string | null;
      employeeId: string;
      leaveTypeId: string;
      policyId: string | null;
      days: number;
      accrualDate: string;
      periodKey: string | null;
      description: string | null;
      createdBy: string | null;
    },
  ): Promise<string | null> {
    const id = randomUUID();
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO peo_leave_accruals
         (id, workspace_id, run_id, employee_id, leave_type_id, policy_id, days, accrual_date,
          period_key, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (employee_id, leave_type_id, period_key) WHERE run_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        id,
        input.workspaceId,
        input.runId,
        input.employeeId,
        input.leaveTypeId,
        input.policyId,
        input.days,
        input.accrualDate,
        input.periodKey,
        input.description,
        input.createdBy,
      ],
    );
    return rows[0]?.id ?? null;
  }

  /** True when this employee+type already received the scheduled credit for the period. */
  async periodCredited(sql: SqlExecutor, employeeId: string, leaveTypeId: string, periodKey: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_leave_accruals
        WHERE employee_id = $1 AND leave_type_id = $2 AND period_key = $3 AND run_id IS NOT NULL`,
      [employeeId, leaveTypeId, periodKey],
    );
    return rows.length > 0;
  }

  async listAccruals(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { employeeId?: string; leaveTypeId?: string; year?: number; managerId?: string },
    page: PageQuery,
  ): Promise<{ items: AccrualRow[]; total: number }> {
    const where = `
      WHERE a.workspace_id = $1
        AND ($2::uuid IS NULL OR a.employee_id = $2)
        AND ($3::uuid IS NULL OR a.leave_type_id = $3)
        AND ($4::int IS NULL OR extract(year FROM a.accrual_date) = $4)
        AND ($5::uuid IS NULL OR e.manager_id = $5)`;
    const params = [workspaceId, filter.employeeId ?? null, filter.leaveTypeId ?? null, filter.year ?? null, filter.managerId ?? null];
    const items = await sql.query<AccrualRow>(
      `SELECT a.id, a.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              a.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName", a.days::float8 AS days,
              to_char(a.accrual_date, 'YYYY-MM-DD') AS "accrualDate", a.period_key AS "periodKey",
              a.run_id AS "runId", a.policy_id AS "policyId", p.name AS "policyName",
              a.description, a.created_at AS "createdAt"
         FROM peo_leave_accruals a
         JOIN peo_employees e ON e.id = a.employee_id
         JOIN peo_leave_types t ON t.id = a.leave_type_id
         LEFT JOIN peo_leave_policies p ON p.id = a.policy_id
        ${where}
        ORDER BY a.accrual_date DESC, a.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_accruals a JOIN peo_employees e ON e.id = a.employee_id ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async listRuns(sql: SqlExecutor, workspaceId: string, limit = 24): Promise<AccrualRunRow[]> {
    return sql.query<AccrualRunRow>(
      `SELECT r.id, r.frequency, r.period_key AS "periodKey", r.triggered_by AS "triggeredBy",
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "startedByName",
              r.employees_processed AS "employeesProcessed", r.credits_created AS "creditsCreated",
              r.days_credited::float8 AS "daysCredited", r.created_at AS "createdAt"
         FROM peo_leave_accrual_runs r
         LEFT JOIN core_users u ON u.id = r.started_by
        WHERE r.workspace_id = $1
        ORDER BY r.created_at DESC
        LIMIT ${limit}`,
      [workspaceId],
    );
  }

  // -- carry-forward -------------------------------------------------------

  async findCarryforward(sql: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<CarryforwardRow | null> {
    const rows = await sql.query<CarryforwardRow>(
      `${CARRY_SELECT} WHERE c.workspace_id = $1 AND c.id = $2 ${lock ? 'FOR UPDATE OF c' : ''}`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listCarryforwards(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; employeeId?: string; managerId?: string; year?: number },
    page: PageQuery,
  ): Promise<{ items: CarryforwardRow[]; total: number }> {
    const where = `
      WHERE c.workspace_id = $1
        AND ($2::text IS NULL OR c.status = $2)
        AND ($3::uuid IS NULL OR c.employee_id = $3)
        AND ($4::uuid IS NULL OR e.manager_id = $4)
        AND ($5::int IS NULL OR c.from_year = $5 OR c.to_year = $5)`;
    const params = [workspaceId, filter.status ?? null, filter.employeeId ?? null, filter.managerId ?? null, filter.year ?? null];
    const items = await sql.query<CarryforwardRow>(
      `${CARRY_SELECT} ${where} ORDER BY c.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_carryforwards c JOIN peo_employees e ON e.id = c.employee_id ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async openCarryforward(
    sql: SqlExecutor,
    employeeId: string,
    leaveTypeId: string,
    fromYear: number,
  ): Promise<{ id: string; status: string } | null> {
    const rows = await sql.query<{ id: string; status: string }>(
      `SELECT id, status FROM peo_leave_carryforwards
        WHERE employee_id = $1 AND leave_type_id = $2 AND from_year = $3
          AND status IN ('pending', 'approved')`,
      [employeeId, leaveTypeId, fromYear],
    );
    return rows[0] ?? null;
  }

  async insertCarryforward(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      fromYear: number;
      days: number;
      status: CarryforwardStatus;
      isAutomatic: boolean;
      note: string | null;
      requestedBy: string;
      decidedBy: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_leave_carryforwards
         (id, workspace_id, employee_id, leave_type_id, from_year, to_year, requested_days, days,
          status, is_automatic, note, requested_by, decided_by, decided_at)
       VALUES ($1, $2, $3, $4, $5, $5 + 1, $6, $6, $7, $8, $9, $10, $11,
               CASE WHEN $11::uuid IS NULL THEN NULL ELSE now() END)`,
      [
        id,
        input.workspaceId,
        input.employeeId,
        input.leaveTypeId,
        input.fromYear,
        input.days,
        input.status,
        input.isAutomatic,
        input.note,
        input.requestedBy,
        input.decidedBy,
      ],
    );
    return id;
  }

  async decideCarryforward(
    sql: SqlExecutor,
    id: string,
    status: CarryforwardStatus,
    decidedBy: string,
    days: number,
    note: string | null,
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_carryforwards
          SET status = $2, decided_by = $3, decided_at = now(), days = $4,
              note = COALESCE($5, note), updated_at = now()
        WHERE id = $1`,
      [id, status, decidedBy, days, note],
    );
  }

  async cancelCarryforward(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_carryforwards SET status = 'cancelled', updated_at = now() WHERE id = $1`,
      [id],
    );
  }
}
