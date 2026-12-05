import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type EncashmentStatus = 'pending' | 'approved' | 'rejected' | 'paid' | 'cancelled';

export type EncashmentRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeUserId: string | null;
  leaveTypeId: string;
  leaveTypeName: string;
  year: number;
  days: number;
  amount: number | null;
  currency: string;
  status: EncashmentStatus;
  note: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  paidAt: Date | null;
  paymentRef: string | null;
  createdAt: Date;
};

export type CompOffStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type CompOffRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeUserId: string | null;
  managerId: string | null;
  managerUserId: string | null;
  leaveTypeId: string;
  leaveTypeName: string;
  workedDate: string;
  requestedDays: number;
  daysCredited: number;
  reason: string | null;
  status: CompOffStatus;
  expiresOn: string | null;
  expiredDays: number;
  decidedByName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
};

const ENCASH_SELECT = `
  SELECT x.id, x.workspace_id AS "workspaceId", x.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.user_id AS "employeeUserId",
         x.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName", x.year,
         x.days::float8 AS days, x.amount::float8 AS amount, x.currency, x.status, x.note,
         NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "decidedByName",
         x.decided_at AS "decidedAt", x.paid_at AS "paidAt", x.payment_ref AS "paymentRef",
         x.created_at AS "createdAt"
    FROM peo_leave_encashments x
    JOIN peo_employees e ON e.id = x.employee_id
    JOIN peo_leave_types t ON t.id = x.leave_type_id
    LEFT JOIN core_users u ON u.id = x.decided_by`;

const COMP_SELECT = `
  SELECT c.id, c.workspace_id AS "workspaceId", c.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.user_id AS "employeeUserId",
         e.manager_id AS "managerId", m.user_id AS "managerUserId",
         c.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName",
         to_char(c.worked_date, 'YYYY-MM-DD') AS "workedDate",
         c.requested_days::float8 AS "requestedDays", c.days_credited::float8 AS "daysCredited",
         c.reason, c.status, to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
         c.expired_days::float8 AS "expiredDays",
         NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "decidedByName",
         c.decided_at AS "decidedAt", c.decision_note AS "decisionNote", c.created_at AS "createdAt"
    FROM peo_leave_comp_offs c
    JOIN peo_employees e ON e.id = c.employee_id
    JOIN peo_leave_types t ON t.id = c.leave_type_id
    LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL
    LEFT JOIN core_users u ON u.id = c.decided_by`;

export class LeaveBenefitRepository {
  // -- encashments ---------------------------------------------------------

  async findEncashment(sql: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<EncashmentRow | null> {
    const rows = await sql.query<EncashmentRow>(
      `${ENCASH_SELECT} WHERE x.workspace_id = $1 AND x.id = $2 ${lock ? 'FOR UPDATE OF x' : ''}`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listEncashments(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; employeeId?: string; year?: number },
    page: PageQuery,
  ): Promise<{ items: EncashmentRow[]; total: number }> {
    const where = `
      WHERE x.workspace_id = $1
        AND ($2::text IS NULL OR x.status = $2)
        AND ($3::uuid IS NULL OR x.employee_id = $3)
        AND ($4::int IS NULL OR x.year = $4)`;
    const params = [workspaceId, filter.status ?? null, filter.employeeId ?? null, filter.year ?? null];
    const items = await sql.query<EncashmentRow>(
      `${ENCASH_SELECT} ${where} ORDER BY x.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_leave_encashments x ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async insertEncashment(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      year: number;
      days: number;
      amount: number | null;
      currency: string;
      note: string | null;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_leave_encashments
         (id, workspace_id, employee_id, leave_type_id, year, days, amount, currency, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        input.workspaceId,
        input.employeeId,
        input.leaveTypeId,
        input.year,
        input.days,
        input.amount,
        input.currency,
        input.note,
        input.createdBy,
      ],
    );
    return id;
  }

  async setEncashmentStatus(
    sql: SqlExecutor,
    id: string,
    status: EncashmentStatus,
    actorUserId: string,
    extra: { paymentRef?: string | null } = {},
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_encashments SET
         status = $2,
         decided_by = CASE WHEN $2 IN ('approved', 'rejected') THEN $3::uuid ELSE decided_by END,
         decided_at = CASE WHEN $2 IN ('approved', 'rejected') THEN now() ELSE decided_at END,
         paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END,
         payment_ref = CASE WHEN $2 = 'paid' THEN $4 ELSE payment_ref END,
         updated_at = now()
       WHERE id = $1`,
      [id, status, actorUserId, extra.paymentRef ?? null],
    );
  }

  // -- comp-off ------------------------------------------------------------

  async findCompOff(sql: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<CompOffRow | null> {
    const rows = await sql.query<CompOffRow>(
      `${COMP_SELECT} WHERE c.workspace_id = $1 AND c.id = $2 ${lock ? 'FOR UPDATE OF c' : ''}`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listCompOffs(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; employeeId?: string; managerId?: string },
    page: PageQuery,
  ): Promise<{ items: CompOffRow[]; total: number }> {
    const where = `
      WHERE c.workspace_id = $1
        AND ($2::text IS NULL OR c.status = $2)
        AND ($3::uuid IS NULL OR c.employee_id = $3)
        AND ($4::uuid IS NULL OR e.manager_id = $4)`;
    const params = [workspaceId, filter.status ?? null, filter.employeeId ?? null, filter.managerId ?? null];
    const items = await sql.query<CompOffRow>(
      `${COMP_SELECT} ${where} ORDER BY c.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_comp_offs c JOIN peo_employees e ON e.id = c.employee_id ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async workedDateTaken(sql: SqlExecutor, employeeId: string, workedDate: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_leave_comp_offs
        WHERE employee_id = $1 AND worked_date = $2::date AND status IN ('pending', 'approved')`,
      [employeeId, workedDate],
    );
    return rows.length > 0;
  }

  async insertCompOff(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      workedDate: string;
      days: number;
      reason: string | null;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_leave_comp_offs
         (id, workspace_id, employee_id, leave_type_id, worked_date, requested_days, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, input.workspaceId, input.employeeId, input.leaveTypeId, input.workedDate, input.days, input.reason, input.createdBy],
    );
    return id;
  }

  async decideCompOff(
    sql: SqlExecutor,
    id: string,
    status: CompOffStatus,
    actorUserId: string,
    values: { daysCredited?: number; expiresOn?: string | null; note?: string | null },
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_comp_offs SET
         status = $2,
         decided_by = CASE WHEN $2 IN ('approved', 'rejected') THEN $3::uuid ELSE decided_by END,
         decided_at = CASE WHEN $2 IN ('approved', 'rejected') THEN now() ELSE decided_at END,
         days_credited = COALESCE($4::numeric, days_credited),
         expires_on = COALESCE($5::date, expires_on),
         decision_note = COALESCE($6, decision_note),
         updated_at = now()
       WHERE id = $1`,
      [id, status, actorUserId, values.daysCredited ?? null, values.expiresOn ?? null, values.note ?? null],
    );
  }

  /** Approved comp-off credits whose window has closed and still carry unused days. */
  async expirableCompOffs(sql: SqlExecutor, workspaceId: string, asOf: string): Promise<CompOffRow[]> {
    return sql.query<CompOffRow>(
      `${COMP_SELECT}
        WHERE c.workspace_id = $1 AND c.status = 'approved' AND c.expires_on < $2::date
          AND c.days_credited > c.expired_days
        ORDER BY c.expires_on, c.created_at
        FOR UPDATE OF c`,
      [workspaceId, asOf],
    );
  }

  async addExpired(sql: SqlExecutor, id: string, days: number): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_comp_offs SET expired_days = expired_days + $2, updated_at = now() WHERE id = $1`,
      [id, days],
    );
  }

  /** Approved comp-off credits that will lapse within the window. */
  async expiringCompOffs(
    sql: SqlExecutor,
    workspaceId: string,
    from: string,
    to: string,
  ): Promise<{ employeeId: string; leaveTypeId: string; expiresOn: string; daysLeft: number }[]> {
    return sql.query(
      `SELECT c.employee_id AS "employeeId", c.leave_type_id AS "leaveTypeId",
              to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
              (c.days_credited - c.expired_days)::float8 AS "daysLeft"
         FROM peo_leave_comp_offs c
         JOIN peo_employees e ON e.id = c.employee_id AND e.deleted_at IS NULL
        WHERE c.workspace_id = $1 AND c.status = 'approved'
          AND c.expires_on BETWEEN $2::date AND $3::date AND c.days_credited > c.expired_days`,
      [workspaceId, from, to],
    );
  }
}
