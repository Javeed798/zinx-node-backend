import { randomUUID } from 'node:crypto';

import type { LeaveAttachment } from '../../dtos/people/leave.schema.js';
import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export type DayPart = 'full' | 'first_half' | 'second_half';

export type LeaveRequestRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeEmail: string;
  employeeAvatarUrl: string | null;
  employeeUserId: string | null;
  managerId: string | null;
  managerUserId: string | null;
  departmentId: string | null;
  departmentName: string | null;
  leaveTypeId: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  leaveTypeColor: string;
  startDate: string;
  endDate: string;
  dayPart: DayPart;
  days: number;
  lopDays: number;
  isLossOfPay: boolean;
  balanceYear: number;
  reason: string | null;
  attachments: LeaveAttachment[];
  status: LeaveStatus;
  decidedByName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  cancelledAt: Date | null;
  createdAt: Date;
};

export type ApprovalRow = {
  id: string;
  action: 'submitted' | 'approved' | 'rejected' | 'cancelled';
  actorName: string | null;
  comment: string | null;
  createdAt: Date;
};

export type RequestFilter = {
  status?: LeaveStatus;
  employeeId?: string;
  managerId?: string;
  leaveTypeId?: string;
  departmentId?: string;
  from?: string;
  to?: string;
  search?: string;
};

export type CalendarLeaveRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeAvatarUrl: string | null;
  managerId: string | null;
  departmentId: string | null;
  departmentName: string | null;
  leaveTypeName: string;
  leaveTypeColor: string;
  startDate: string;
  endDate: string;
  dayPart: DayPart;
  status: LeaveStatus;
};

export type ExportRow = {
  id: string;
  employee: string;
  email: string;
  department: string | null;
  leaveType: string;
  startDate: string;
  endDate: string;
  dayPart: string;
  days: number;
  lopDays: number;
  status: string;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
};

const SELECT = `
  SELECT r.id, r.workspace_id AS "workspaceId", r.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.email AS "employeeEmail",
         e.avatar_url AS "employeeAvatarUrl", e.user_id AS "employeeUserId",
         e.manager_id AS "managerId", m.user_id AS "managerUserId",
         e.department_id AS "departmentId", d.name AS "departmentName",
         r.leave_type_id AS "leaveTypeId", t.code AS "leaveTypeCode", t.name AS "leaveTypeName",
         t.color AS "leaveTypeColor",
         to_char(r.start_date, 'YYYY-MM-DD') AS "startDate",
         to_char(r.end_date, 'YYYY-MM-DD') AS "endDate",
         r.day_part AS "dayPart", r.days::float8 AS days, r.lop_days::float8 AS "lopDays",
         r.is_loss_of_pay AS "isLossOfPay", r.balance_year AS "balanceYear",
         r.reason, r.attachments, r.status,
         NULLIF(trim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), '') AS "decidedByName",
         r.decided_at AS "decidedAt", r.decision_note AS "decisionNote",
         r.cancelled_at AS "cancelledAt", r.created_at AS "createdAt"
    FROM peo_leave_requests r
    JOIN peo_employees e ON e.id = r.employee_id
    JOIN peo_leave_types t ON t.id = r.leave_type_id
    LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL
    LEFT JOIN cfg_options d ON d.id = e.department_id
    LEFT JOIN peo_employees a ON a.id = r.decided_by_employee`;

const FILTER = `
  WHERE r.workspace_id = $1
    AND ($2::text IS NULL OR r.status = $2)
    AND ($3::uuid IS NULL OR r.employee_id = $3)
    AND ($4::uuid IS NULL OR e.manager_id = $4)
    AND ($5::uuid IS NULL OR r.leave_type_id = $5)
    AND ($6::uuid IS NULL OR e.department_id = $6)
    AND ($7::date IS NULL OR r.end_date >= $7)
    AND ($8::date IS NULL OR r.start_date <= $8)
    AND ($9::text IS NULL OR (e.first_name || ' ' || e.last_name) ILIKE $9 OR e.email ILIKE $9
         OR t.name ILIKE $9 OR r.reason ILIKE $9)`;

function filterParams(workspaceId: string, filter: RequestFilter): unknown[] {
  return [
    workspaceId,
    filter.status ?? null,
    filter.employeeId ?? null,
    filter.managerId ?? null,
    filter.leaveTypeId ?? null,
    filter.departmentId ?? null,
    filter.from ?? null,
    filter.to ?? null,
    filter.search ? `%${filter.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null,
  ];
}

export class LeaveRequestRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: RequestFilter,
    page: PageQuery,
  ): Promise<{ items: LeaveRequestRow[]; total: number }> {
    const params = filterParams(workspaceId, filter);
    const items = await sql.query<LeaveRequestRow>(
      `${SELECT} ${FILTER}
       ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC
       LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_requests r
         JOIN peo_employees e ON e.id = r.employee_id
         JOIN peo_leave_types t ON t.id = r.leave_type_id
        ${FILTER}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<LeaveRequestRow | null> {
    const rows = await sql.query<LeaveRequestRow>(
      `${SELECT} WHERE r.workspace_id = $1 AND r.id = $2 ${lock ? 'FOR UPDATE OF r' : ''}`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      startDate: string;
      endDate: string;
      dayPart: DayPart;
      days: number;
      lopDays: number;
      balanceYear: number;
      reason: string | null;
      attachments: LeaveAttachment[];
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_leave_requests
         (id, workspace_id, employee_id, leave_type_id, start_date, end_date, day_part, days,
          lop_days, is_loss_of_pay, balance_year, reason, attachments, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)`,
      [
        id,
        input.workspaceId,
        input.employeeId,
        input.leaveTypeId,
        input.startDate,
        input.endDate,
        input.dayPart,
        input.days,
        input.lopDays,
        input.lopDays > 0,
        input.balanceYear,
        input.reason,
        JSON.stringify(input.attachments),
        input.createdBy,
      ],
    );
    return id;
  }

  async setStatus(
    sql: SqlExecutor,
    id: string,
    status: LeaveStatus,
    decision: { employeeId: string | null; userId: string; note: string | null },
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_leave_requests SET
         status = $2,
         decided_by_employee = CASE WHEN $2 IN ('approved', 'rejected') THEN $3::uuid ELSE decided_by_employee END,
         decided_by_user = CASE WHEN $2 IN ('approved', 'rejected') THEN $4::uuid ELSE decided_by_user END,
         decided_at = CASE WHEN $2 IN ('approved', 'rejected') THEN now() ELSE decided_at END,
         decision_note = COALESCE($5, decision_note),
         cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() ELSE cancelled_at END,
         updated_at = now()
       WHERE id = $1`,
      [id, status, decision.employeeId, decision.userId, decision.note],
    );
  }

  async addApproval(
    sql: SqlExecutor,
    input: {
      requestId: string;
      action: ApprovalRow['action'];
      actorUserId: string;
      actorEmployeeId: string | null;
      comment: string | null;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_leave_approvals (id, request_id, action, actor_user_id, actor_employee_id, comment)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), input.requestId, input.action, input.actorUserId, input.actorEmployeeId, input.comment],
    );
  }

  async approvals(sql: SqlExecutor, requestId: string): Promise<ApprovalRow[]> {
    return sql.query<ApprovalRow>(
      `SELECT a.id, a.action, a.comment, a.created_at AS "createdAt",
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "actorName"
         FROM peo_leave_approvals a
         LEFT JOIN core_users u ON u.id = a.actor_user_id
        WHERE a.request_id = $1
        ORDER BY a.created_at, a.id`,
      [requestId],
    );
  }

  /** Locks the employee row so concurrent requests from one person queue up. */
  async lockEmployee(sql: SqlExecutor, employeeId: string): Promise<void> {
    await sql.query(`SELECT id FROM peo_employees WHERE id = $1 FOR UPDATE`, [employeeId]);
  }

  /**
   * Another pending/approved request touching these dates. Two half-days on the
   * same date but different halves (morning + afternoon) are allowed.
   */
  async overlapping(
    sql: SqlExecutor,
    employeeId: string,
    startDate: string,
    endDate: string,
    dayPart: DayPart,
  ): Promise<{ id: string; startDate: string; endDate: string; status: LeaveStatus } | null> {
    const rows = await sql.query<{ id: string; startDate: string; endDate: string; status: LeaveStatus }>(
      `SELECT id, to_char(start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(end_date, 'YYYY-MM-DD') AS "endDate", status
         FROM peo_leave_requests
        WHERE employee_id = $1 AND status IN ('pending', 'approved')
          AND start_date <= $3::date AND end_date >= $2::date
          AND NOT (day_part <> 'full' AND $4::text <> 'full' AND day_part <> $4::text
                   AND start_date = $2::date AND end_date = $3::date)
        LIMIT 1`,
      [employeeId, startDate, endDate, dayPart],
    );
    return rows[0] ?? null;
  }

  async pendingCount(
    sql: SqlExecutor,
    workspaceId: string,
    managerId: string | null,
  ): Promise<number> {
    const rows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_requests r JOIN peo_employees e ON e.id = r.employee_id
        WHERE r.workspace_id = $1 AND r.status = 'pending'
          AND ($2::uuid IS NULL OR e.manager_id = $2)`,
      [workspaceId, managerId],
    );
    return rows[0]?.total ?? 0;
  }

  async calendar(
    sql: SqlExecutor,
    workspaceId: string,
    range: { from: string; to: string; departmentId?: string; includePending: boolean },
  ): Promise<CalendarLeaveRow[]> {
    return sql.query<CalendarLeaveRow>(
      `SELECT r.id, r.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              e.avatar_url AS "employeeAvatarUrl", e.manager_id AS "managerId",
              e.department_id AS "departmentId", d.name AS "departmentName",
              t.name AS "leaveTypeName", t.color AS "leaveTypeColor",
              to_char(r.start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(r.end_date, 'YYYY-MM-DD') AS "endDate",
              r.day_part AS "dayPart", r.status
         FROM peo_leave_requests r
         JOIN peo_employees e ON e.id = r.employee_id AND e.deleted_at IS NULL
         JOIN peo_leave_types t ON t.id = r.leave_type_id
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE r.workspace_id = $1
          AND (r.status = 'approved' OR ($4::boolean AND r.status = 'pending'))
          AND r.start_date <= $3::date AND r.end_date >= $2::date
          AND ($5::uuid IS NULL OR e.department_id = $5)
        ORDER BY r.start_date, lower(e.first_name)`,
      [workspaceId, range.from, range.to, range.includePending, range.departmentId ?? null],
    );
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: RequestFilter): Promise<ExportRow[]> {
    return sql.query<ExportRow>(
      `SELECT r.id, trim(e.first_name || ' ' || e.last_name) AS employee, e.email,
              d.name AS department, t.name AS "leaveType",
              to_char(r.start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(r.end_date, 'YYYY-MM-DD') AS "endDate",
              r.day_part AS "dayPart", r.days::float8 AS days, r.lop_days::float8 AS "lopDays",
              r.status, r.reason,
              NULLIF(trim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), '') AS "decidedBy",
              r.decided_at AS "decidedAt", r.decision_note AS "decisionNote", r.created_at AS "createdAt"
         FROM peo_leave_requests r
         JOIN peo_employees e ON e.id = r.employee_id
         JOIN peo_leave_types t ON t.id = r.leave_type_id
         LEFT JOIN cfg_options d ON d.id = e.department_id
         LEFT JOIN peo_employees a ON a.id = r.decided_by_employee
        ${FILTER}
        ORDER BY r.created_at DESC
        LIMIT 20000`,
      filterParams(workspaceId, filter),
    );
  }
}
