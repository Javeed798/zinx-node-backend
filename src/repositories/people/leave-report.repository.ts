import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type ReminderRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeAvatarUrl: string | null;
  leaveTypeId: string;
  leaveTypeName: string;
  expiryDate: string;
  daysAtRisk: number;
  daysUntilExpiry: number;
  source: 'year_end' | 'comp_off' | 'manual';
  notified: boolean;
  remindedAt: Date;
};

export type AnalyticsStats = {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  cancelled: number;
  approvedDays: number;
  averageDays: number;
  onLeaveToday: number;
};

export type AnalyticsPayload = {
  year: number;
  stats: AnalyticsStats;
  statusDistribution: { name: string; value: number }[];
  byType: { leaveTypeId: string; name: string; color: string; requests: number; days: number }[];
  byMonth: { month: number; pending: number; approved: number; rejected: number; cancelled: number; days: number }[];
  byDepartment: { name: string; requests: number; days: number }[];
  topEmployees: { employeeId: string; name: string; requests: number; days: number }[];
  balanceByType: { leaveTypeId: string; name: string; color: string; allocated: number; used: number; available: number }[];
};

const REMINDER_SELECT = `
  SELECT x.id, x.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         e.avatar_url AS "employeeAvatarUrl", x.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName",
         to_char(x.expiry_date, 'YYYY-MM-DD') AS "expiryDate", x.days_at_risk::float8 AS "daysAtRisk",
         (x.expiry_date - CURRENT_DATE)::int AS "daysUntilExpiry",
         x.source, x.notified, x.reminded_at AS "remindedAt"
    FROM peo_leave_expiry_reminders x
    JOIN peo_employees e ON e.id = x.employee_id
    JOIN peo_leave_types t ON t.id = x.leave_type_id`;

export class LeaveReportRepository {
  async listReminders(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { employeeId?: string; managerId?: string; withinDays?: number },
  ): Promise<ReminderRow[]> {
    return sql.query<ReminderRow>(
      `${REMINDER_SELECT}
        WHERE x.workspace_id = $1 AND x.expiry_date >= CURRENT_DATE AND e.deleted_at IS NULL
          AND ($2::uuid IS NULL OR x.employee_id = $2)
          AND ($3::uuid IS NULL OR e.manager_id = $3)
          AND ($4::int IS NULL OR x.expiry_date <= CURRENT_DATE + $4::int)
        ORDER BY x.expiry_date, lower(e.first_name)
        LIMIT 500`,
      [workspaceId, filter.employeeId ?? null, filter.managerId ?? null, filter.withinDays ?? null],
    );
  }

  /**
   * Insert or refresh a reminder. `notify` is true when the employee should be
   * pinged now (new row, or not pinged in the last 7 days).
   */
  async upsertReminder(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      expiryDate: string;
      daysAtRisk: number;
      source: 'year_end' | 'comp_off' | 'manual';
      createdBy: string | null;
    },
  ): Promise<{ id: string; notify: boolean }> {
    const rows = await sql.query<{ id: string; notify: boolean }>(
      `INSERT INTO peo_leave_expiry_reminders
         (id, workspace_id, employee_id, leave_type_id, expiry_date, days_at_risk, days_until_expiry,
          source, created_by)
       VALUES ($1, $2, $3, $4, $5::date, $6, GREATEST(($5::date - CURRENT_DATE), 0), $7, $8)
       ON CONFLICT (employee_id, leave_type_id, expiry_date, source) DO UPDATE SET
         days_at_risk = EXCLUDED.days_at_risk,
         days_until_expiry = EXCLUDED.days_until_expiry,
         reminded_at = CASE WHEN peo_leave_expiry_reminders.reminded_at < now() - interval '7 days'
                            THEN now() ELSE peo_leave_expiry_reminders.reminded_at END
       RETURNING id,
         (xmax = 0 OR peo_leave_expiry_reminders.reminded_at >= now() - interval '1 minute') AS notify`,
      [
        randomUUID(),
        input.workspaceId,
        input.employeeId,
        input.leaveTypeId,
        input.expiryDate,
        input.daysAtRisk,
        input.source,
        input.createdBy,
      ],
    );
    return rows[0] ?? { id: '', notify: false };
  }

  async markNotified(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(`UPDATE peo_leave_expiry_reminders SET notified = true WHERE id = $1`, [id]);
  }

  async openBalances(
    sql: SqlExecutor,
    workspaceId: string,
    year: number,
  ): Promise<{ employeeId: string; leaveTypeId: string; available: number }[]> {
    return sql.query(
      `SELECT b.employee_id AS "employeeId", b.leave_type_id AS "leaveTypeId",
              (b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out)::float8 AS available
         FROM peo_leave_balances b
         JOIN peo_employees e ON e.id = b.employee_id AND e.deleted_at IS NULL
                             AND e.status IN ('active', 'on_leave')
         JOIN peo_leave_types t ON t.id = b.leave_type_id AND t.deleted_at IS NULL AND t.is_active
        WHERE b.workspace_id = $1 AND b.year = $2 AND t.is_paid AND NOT t.is_comp_off
          AND (b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out) > 0`,
      [workspaceId, year],
    );
  }

  async analytics(
    sql: SqlExecutor,
    workspaceId: string,
    year: number,
    managerId: string | null,
  ): Promise<AnalyticsPayload> {
    const base = `
      FROM peo_leave_requests r
      JOIN peo_employees e ON e.id = r.employee_id
      JOIN peo_leave_types t ON t.id = r.leave_type_id
      LEFT JOIN cfg_options d ON d.id = e.department_id
     WHERE r.workspace_id = $1 AND extract(year FROM r.start_date) = $2
       AND ($3::uuid IS NULL OR e.manager_id = $3)`;
    const params = [workspaceId, year, managerId];

    const stats = await sql.query<AnalyticsStats>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
              count(*) FILTER (WHERE r.status = 'approved')::int AS approved,
              count(*) FILTER (WHERE r.status = 'rejected')::int AS rejected,
              count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
              COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::float8 AS "approvedDays",
              COALESCE(avg(r.days), 0)::float8 AS "averageDays",
              count(*) FILTER (WHERE r.status = 'approved'
                AND CURRENT_DATE BETWEEN r.start_date AND r.end_date)::int AS "onLeaveToday"
       ${base}`,
      params,
    );
    const byType = await sql.query<AnalyticsPayload['byType'][number]>(
      `SELECT t.id AS "leaveTypeId", t.name, t.color, count(*)::int AS requests,
              COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::float8 AS days
       ${base} AND r.status <> 'cancelled'
       GROUP BY t.id, t.name, t.color, t.sort_order ORDER BY t.sort_order, t.name`,
      params,
    );
    const byMonth = await sql.query<AnalyticsPayload['byMonth'][number]>(
      `SELECT m AS month,
              count(r.id) FILTER (WHERE r.status = 'pending')::int AS pending,
              count(r.id) FILTER (WHERE r.status = 'approved')::int AS approved,
              count(r.id) FILTER (WHERE r.status = 'rejected')::int AS rejected,
              count(r.id) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
              COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::float8 AS days
         FROM generate_series(1, 12) m
         LEFT JOIN (
           SELECT r.id, r.status, r.days, extract(month FROM r.start_date)::int AS mon
           ${base}
         ) r ON r.mon = m
        GROUP BY m ORDER BY m`,
      params,
    );
    const byDepartment = await sql.query<AnalyticsPayload['byDepartment'][number]>(
      `SELECT COALESCE(d.name, 'No department') AS name, count(*)::int AS requests,
              COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::float8 AS days
       ${base} AND r.status <> 'cancelled'
       GROUP BY d.name ORDER BY requests DESC, name`,
      params,
    );
    const topEmployees = await sql.query<AnalyticsPayload['topEmployees'][number]>(
      `SELECT e.id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS name,
              count(*)::int AS requests,
              COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::float8 AS days
       ${base} AND r.status <> 'cancelled'
       GROUP BY e.id, e.first_name, e.last_name ORDER BY days DESC, requests DESC LIMIT 10`,
      params,
    );
    const balanceByType = await sql.query<AnalyticsPayload['balanceByType'][number]>(
      `SELECT t.id AS "leaveTypeId", t.name, t.color,
              COALESCE(sum(b.allocated), 0)::float8 AS allocated,
              COALESCE(sum(b.used), 0)::float8 AS used,
              COALESCE(sum(b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out), 0)::float8 AS available
         FROM peo_leave_balances b
         JOIN peo_leave_types t ON t.id = b.leave_type_id
         JOIN peo_employees e ON e.id = b.employee_id AND e.deleted_at IS NULL
        WHERE b.workspace_id = $1 AND b.year = $2 AND t.is_paid
          AND ($3::uuid IS NULL OR e.manager_id = $3)
        GROUP BY t.id, t.name, t.color, t.sort_order ORDER BY t.sort_order, t.name`,
      params,
    );

    const s =
      stats[0] ??
      ({ total: 0, pending: 0, approved: 0, rejected: 0, cancelled: 0, approvedDays: 0, averageDays: 0, onLeaveToday: 0 } as AnalyticsStats);
    return {
      year,
      stats: s,
      statusDistribution: [
        { name: 'pending', value: s.pending },
        { name: 'approved', value: s.approved },
        { name: 'rejected', value: s.rejected },
        { name: 'cancelled', value: s.cancelled },
      ].filter((entry) => entry.value > 0),
      byType,
      byMonth,
      byDepartment,
      topEmployees,
      balanceByType,
    };
  }
}
