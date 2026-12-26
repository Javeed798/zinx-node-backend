import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { SessionRow } from './attendance.repository.js';

export type RecordListRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  avatarUrl: string | null;
  workDate: string;
  status: string;
  totalWorkedSeconds: number;
  breakSeconds: number;
  overtimeSeconds: number;
  lateArrivalMinutes: number;
  earlyDepartureMinutes: number;
  missedPunches: number;
  shiftName: string | null;
  sessionCount: number;
  firstIn: Date | null;
  lastOut: Date | null;
  hasOpenSession: boolean;
};

export type RecordFilter = {
  /** Employees the caller may see; `null` = everyone. */
  ids: readonly string[] | null;
  employeeId?: string;
  from?: string;
  to?: string;
  status?: string;
  departmentId?: string;
};

export type LiveRow = {
  sessionId: string;
  employeeId: string;
  employeeName: string;
  jobTitle: string;
  departmentName: string | null;
  avatarUrl: string | null;
  source: string;
  locationName: string | null;
  startedAt: Date;
  breakStartedAt: Date | null;
  breakKind: string | null;
  completedBreakSeconds: number;
};

export type EmployeeAggregate = {
  employeeId: string;
  name: string;
  departmentId: string | null;
  departmentName: string | null;
  joinDate: string;
  status: string;
  presentDays: number;
  workedSeconds: number;
  breakSeconds: number;
  overtimeSeconds: number;
  lateDays: number;
  punctualDays: number;
  /** Approved full-day leave already taken in the range (not an absence). */
  leaveDays: number;
  leaveDate: string | null;
};

export type DayAggregate = { workDate: string; present: number; workedSeconds: number };
export type MonthAggregate = { month: string; present: number; overtimeSeconds: number; workedSeconds: number; breakSeconds: number };
export type ReportBucket = {
  label: string;
  days: number;
  totalSeconds: number;
  overtimeSeconds: number;
  breakSeconds: number;
  lateDays: number;
};

export type PendingCounts = {
  corrections: number;
  swaps: number;
  timesheets: number;
  overtime: number;
  anomalies: number;
};

const LIST_FROM = `
  FROM peo_attendance_records r
  JOIN peo_employees e ON e.id = r.employee_id
  LEFT JOIN cfg_options d ON d.id = e.department_id
  LEFT JOIN peo_shifts sh ON sh.id = r.shift_id
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS cnt,
           min(s.started_at) AS first_in,
           max(s.ended_at) AS last_out,
           bool_or(s.ended_at IS NULL) AS has_open
      FROM peo_attendance_sessions s WHERE s.record_id = r.id
  ) sess ON true`;

const LIST_WHERE = `
  WHERE r.workspace_id = $1
    AND ($2::uuid[] IS NULL OR r.employee_id = ANY($2::uuid[]))
    AND ($3::uuid IS NULL OR r.employee_id = $3)
    AND ($4::date IS NULL OR r.work_date >= $4::date)
    AND ($5::date IS NULL OR r.work_date <= $5::date)
    AND ($6::text IS NULL OR r.status = $6)
    AND ($7::uuid IS NULL OR e.department_id = $7)`;

const LIST_SELECT = `
  SELECT r.id,
         r.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         e.avatar_url AS "avatarUrl",
         to_char(r.work_date, 'YYYY-MM-DD') AS "workDate",
         r.status,
         r.total_worked_seconds AS "totalWorkedSeconds",
         r.break_seconds AS "breakSeconds",
         r.overtime_seconds AS "overtimeSeconds",
         r.late_arrival_minutes AS "lateArrivalMinutes",
         r.early_departure_minutes AS "earlyDepartureMinutes",
         r.missed_punches AS "missedPunches",
         sh.name AS "shiftName",
         coalesce(sess.cnt, 0) AS "sessionCount",
         sess.first_in AS "firstIn",
         sess.last_out AS "lastOut",
         coalesce(sess.has_open, false) AS "hasOpenSession"
  ${LIST_FROM}`;

function listParams(workspaceId: string, filter: RecordFilter): unknown[] {
  return [
    workspaceId,
    filter.ids,
    filter.employeeId ?? null,
    filter.from ?? null,
    filter.to ?? null,
    filter.status ?? null,
    filter.departmentId ?? null,
  ];
}

export class AttendanceQueryRepository {
  async listRecords(
    sql: SqlExecutor,
    workspaceId: string,
    filter: RecordFilter,
    page: PageQuery,
  ): Promise<{ items: RecordListRow[]; total: number }> {
    const params = listParams(workspaceId, filter);
    const items = await sql.query<RecordListRow>(
      `${LIST_SELECT} ${LIST_WHERE}
        ORDER BY r.work_date DESC, lower(e.first_name), lower(e.last_name)
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_attendance_records r JOIN peo_employees e ON e.id = r.employee_id ${LIST_WHERE}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async exportRecords(sql: SqlExecutor, workspaceId: string, filter: RecordFilter): Promise<RecordListRow[]> {
    return sql.query<RecordListRow>(
      `${LIST_SELECT} ${LIST_WHERE}
        ORDER BY r.work_date DESC, lower(e.first_name), lower(e.last_name)
        LIMIT 20000`,
      listParams(workspaceId, filter),
    );
  }

  async findRecordRow(sql: SqlExecutor, workspaceId: string, id: string): Promise<RecordListRow | null> {
    const rows = await sql.query<RecordListRow>(
      `${LIST_SELECT} WHERE r.workspace_id = $1 AND r.id = $2`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async live(sql: SqlExecutor, workspaceId: string, ids: readonly string[] | null): Promise<LiveRow[]> {
    return sql.query<LiveRow>(
      `SELECT s.id AS "sessionId",
              e.id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              e.job_title AS "jobTitle",
              d.name AS "departmentName",
              e.avatar_url AS "avatarUrl",
              s.source,
              l.name AS "locationName",
              s.started_at AS "startedAt",
              ob.started_at AS "breakStartedAt",
              ob.kind AS "breakKind",
              coalesce((SELECT sum(extract(epoch FROM (b.ended_at - b.started_at)))
                          FROM peo_attendance_breaks b
                         WHERE b.session_id = s.id AND b.ended_at IS NOT NULL), 0)::int AS "completedBreakSeconds"
         FROM peo_attendance_sessions s
         JOIN peo_employees e ON e.id = s.employee_id
         LEFT JOIN cfg_options d ON d.id = e.department_id
         LEFT JOIN peo_locations l ON l.id = s.location_id
         LEFT JOIN peo_attendance_breaks ob ON ob.session_id = s.id AND ob.ended_at IS NULL
        WHERE s.workspace_id = $1 AND s.ended_at IS NULL
          AND ($2::uuid[] IS NULL OR s.employee_id = ANY($2::uuid[]))
        ORDER BY s.started_at DESC
        LIMIT 500`,
      [workspaceId, ids],
    );
  }

  /** Employees in scope with at least one finished session on `date`. */
  async finishedOn(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    date: string,
  ): Promise<{ employeeId: string; employeeName: string; firstIn: Date; lastOut: Date; workedSeconds: number }[]> {
    return sql.query(
      `SELECT r.employee_id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              min(s.started_at) AS "firstIn",
              max(s.ended_at) AS "lastOut",
              r.total_worked_seconds AS "workedSeconds"
         FROM peo_attendance_records r
         JOIN peo_employees e ON e.id = r.employee_id
         JOIN peo_attendance_sessions s ON s.record_id = r.id
        WHERE r.workspace_id = $1 AND r.work_date = $2::date
          AND ($3::uuid[] IS NULL OR r.employee_id = ANY($3::uuid[]))
        GROUP BY r.id, e.first_name, e.last_name
       HAVING bool_and(s.ended_at IS NOT NULL)
        ORDER BY max(s.ended_at) DESC`,
      [workspaceId, date, ids],
    );
  }

  /** Active employees with no session at all on `date`. */
  async notClockedIn(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    date: string,
  ): Promise<{ employeeId: string; employeeName: string; jobTitle: string; departmentName: string | null }[]> {
    return sql.query(
      `SELECT e.id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              e.job_title AS "jobTitle",
              d.name AS "departmentName"
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'active'
          AND e.join_date <= $3::date
          AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
          AND NOT EXISTS (
            SELECT 1 FROM peo_attendance_records r
              JOIN peo_attendance_sessions s ON s.record_id = r.id
             WHERE r.employee_id = e.id AND r.work_date = $3::date)
        ORDER BY lower(e.first_name)`,
      [workspaceId, ids, date],
    );
  }

  async employeeAggregates(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    departmentId: string | null,
    from: string,
    to: string,
  ): Promise<EmployeeAggregate[]> {
    return sql.query<EmployeeAggregate>(
      `SELECT e.id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS name,
              e.department_id AS "departmentId",
              d.name AS "departmentName",
              to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate",
              to_char(e.leave_date, 'YYYY-MM-DD') AS "leaveDate",
              e.status,
              (count(r.id) FILTER (WHERE r.status = 'present'))::int AS "presentDays",
              (count(r.id) FILTER (WHERE r.status = 'leave' AND r.work_date <= current_date))::int AS "leaveDays",
              coalesce(sum(r.total_worked_seconds), 0)::int AS "workedSeconds",
              coalesce(sum(r.break_seconds), 0)::int AS "breakSeconds",
              coalesce(sum(r.overtime_seconds), 0)::int AS "overtimeSeconds",
              (count(r.id) FILTER (WHERE r.late_arrival_minutes > 0))::int AS "lateDays",
              (count(r.id) FILTER (WHERE r.status = 'present' AND r.late_arrival_minutes = 0
                                     AND r.early_departure_minutes = 0 AND r.missed_punches = 0))::int AS "punctualDays"
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
         LEFT JOIN peo_attendance_records r
           ON r.employee_id = e.id AND r.work_date BETWEEN $4::date AND $5::date
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
          AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR e.department_id = $3)
        GROUP BY e.id, d.name
       HAVING e.status IN ('active', 'on_leave') OR count(r.id) > 0
        ORDER BY lower(trim(e.first_name || ' ' || e.last_name))`,
      [workspaceId, ids, departmentId, from, to],
    );
  }

  async dayAggregates(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    departmentId: string | null,
    from: string,
    to: string,
  ): Promise<DayAggregate[]> {
    return sql.query<DayAggregate>(
      `SELECT to_char(r.work_date, 'YYYY-MM-DD') AS "workDate",
              (count(*) FILTER (WHERE r.status = 'present'))::int AS present,
              coalesce(sum(r.total_worked_seconds), 0)::int AS "workedSeconds"
         FROM peo_attendance_records r
         JOIN peo_employees e ON e.id = r.employee_id
        WHERE r.workspace_id = $1 AND r.work_date BETWEEN $4::date AND $5::date
          AND ($2::uuid[] IS NULL OR r.employee_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR e.department_id = $3)
        GROUP BY r.work_date
        ORDER BY r.work_date`,
      [workspaceId, ids, departmentId, from, to],
    );
  }

  async monthAggregates(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    departmentId: string | null,
    from: string,
    to: string,
  ): Promise<MonthAggregate[]> {
    return sql.query<MonthAggregate>(
      `SELECT to_char(date_trunc('month', r.work_date), 'YYYY-MM-DD') AS month,
              (count(*) FILTER (WHERE r.status = 'present'))::int AS present,
              coalesce(sum(r.overtime_seconds), 0)::int AS "overtimeSeconds",
              coalesce(sum(r.total_worked_seconds), 0)::int AS "workedSeconds",
              coalesce(sum(r.break_seconds), 0)::int AS "breakSeconds"
         FROM peo_attendance_records r
         JOIN peo_employees e ON e.id = r.employee_id
        WHERE r.workspace_id = $1 AND r.work_date BETWEEN $4::date AND $5::date
          AND ($2::uuid[] IS NULL OR r.employee_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR e.department_id = $3)
        GROUP BY 1
        ORDER BY 1`,
      [workspaceId, ids, departmentId, from, to],
    );
  }

  async statusDistribution(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    departmentId: string | null,
    from: string,
    to: string,
  ): Promise<{ label: string; count: number }[]> {
    return sql.query<{ label: string; count: number }>(
      `SELECT r.status AS label, count(*)::int AS count
         FROM peo_attendance_records r
         JOIN peo_employees e ON e.id = r.employee_id
        WHERE r.workspace_id = $1 AND r.work_date BETWEEN $4::date AND $5::date
          AND ($2::uuid[] IS NULL OR r.employee_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR e.department_id = $3)
        GROUP BY r.status ORDER BY count(*) DESC`,
      [workspaceId, ids, departmentId, from, to],
    );
  }

  async report(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    unit: 'day' | 'week' | 'month',
    from: string,
    to: string,
  ): Promise<ReportBucket[]> {
    return sql.query<ReportBucket>(
      `SELECT to_char(date_trunc('${unit}', r.work_date), 'YYYY-MM-DD') AS label,
              (count(*) FILTER (WHERE r.status = 'present'))::int AS days,
              coalesce(sum(r.total_worked_seconds), 0)::int AS "totalSeconds",
              coalesce(sum(r.overtime_seconds), 0)::int AS "overtimeSeconds",
              coalesce(sum(r.break_seconds), 0)::int AS "breakSeconds",
              (count(*) FILTER (WHERE r.late_arrival_minutes > 0))::int AS "lateDays"
         FROM peo_attendance_records r
        WHERE r.workspace_id = $1 AND r.work_date BETWEEN $3::date AND $4::date
          AND ($2::uuid[] IS NULL OR r.employee_id = ANY($2::uuid[]))
        GROUP BY 1
        ORDER BY 1 DESC`,
      [workspaceId, ids, from, to],
    );
  }

  async pendingCounts(sql: SqlExecutor, workspaceId: string, ids: readonly string[] | null): Promise<PendingCounts> {
    const rows = await sql.query<PendingCounts>(
      `SELECT
         (SELECT count(*)::int FROM peo_attendance_corrections c
           WHERE c.workspace_id = $1 AND c.status = 'pending'
             AND ($2::uuid[] IS NULL OR c.employee_id = ANY($2::uuid[]))) AS corrections,
         (SELECT count(*)::int FROM peo_shift_swaps w
           WHERE w.workspace_id = $1 AND w.status = 'pending'
             AND ($2::uuid[] IS NULL OR w.requester_id = ANY($2::uuid[]))) AS swaps,
         (SELECT count(*)::int FROM peo_timesheets t
           WHERE t.workspace_id = $1 AND t.status = 'submitted'
             AND ($2::uuid[] IS NULL OR t.employee_id = ANY($2::uuid[]))) AS timesheets,
         (SELECT count(*)::int FROM peo_overtime_requests o
           WHERE o.workspace_id = $1 AND o.status = 'pending'
             AND ($2::uuid[] IS NULL OR o.employee_id = ANY($2::uuid[]))) AS overtime,
         (SELECT count(*)::int FROM peo_attendance_anomalies a
           WHERE a.workspace_id = $1 AND NOT a.resolved
             AND ($2::uuid[] IS NULL OR a.employee_id = ANY($2::uuid[]))) AS anomalies`,
      [workspaceId, ids],
    );
    return rows[0]!;
  }
}

export type SessionDetail = SessionRow & { employeeName: string; departmentName: string | null; workDate: string };
