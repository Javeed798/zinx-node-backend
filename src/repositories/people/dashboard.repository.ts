import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import { PeoEmployeeRecord } from '../../persistence/peo-employee.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type Slice = { label: string; count: number };

/** Read-only aggregates behind the People dashboard. */
export class DashboardRepository {
  async headcount(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{
      total: number;
      active: number;
      onLeave: number;
      joinedLast30: number;
      leftLast90: number;
      avgTenureMonths: number | null;
      withoutManager: number;
    }>(
      `SELECT count(*) FILTER (WHERE status IN ('active', 'on_leave'))::int AS total,
              count(*) FILTER (WHERE status = 'active')::int AS active,
              count(*) FILTER (WHERE status = 'on_leave')::int AS "onLeave",
              count(*) FILTER (WHERE join_date >= current_date - 30 AND status <> 'terminated')::int AS "joinedLast30",
              count(*) FILTER (WHERE status = 'terminated' AND leave_date >= current_date - 90)::int AS "leftLast90",
              round(avg((current_date - join_date) / 30.4375)
                    FILTER (WHERE status IN ('active', 'on_leave')))::float8 AS "avgTenureMonths",
              count(*) FILTER (WHERE manager_id IS NULL AND status IN ('active', 'on_leave'))::int AS "withoutManager"
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0];
  }

  async byDepartment(sql: SqlExecutor, workspaceId: string): Promise<Slice[]> {
    return sql.query<Slice>(
      `SELECT coalesce(d.name, 'Unassigned') AS label, count(*)::int AS count
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active', 'on_leave')
        GROUP BY 1 ORDER BY 2 DESC, 1`,
      [workspaceId],
    );
  }

  async byEmploymentType(sql: SqlExecutor, workspaceId: string): Promise<Slice[]> {
    return sql.query<Slice>(
      `SELECT initcap(replace(employment_type, '_', ' ')) AS label, count(*)::int AS count
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active', 'on_leave')
        GROUP BY employment_type ORDER BY 2 DESC`,
      [workspaceId],
    );
  }

  /** Joiners per month for the last six months, oldest first (empty months included). */
  async joinersByMonth(sql: SqlExecutor, workspaceId: string): Promise<{ month: string; joined: number; left: number }[]> {
    return sql.query<{ month: string; joined: number; left: number }>(
      `WITH months AS (
         SELECT date_trunc('month', current_date) - (n || ' month')::interval AS m
           FROM generate_series(5, 0, -1) AS n)
       SELECT to_char(months.m, 'YYYY-MM') AS month,
              (SELECT count(*)::int FROM peo_employees e
                WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
                  AND date_trunc('month', e.join_date) = months.m) AS joined,
              (SELECT count(*)::int FROM peo_employees e
                WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'terminated'
                  AND date_trunc('month', e.leave_date) = months.m) AS left
         FROM months ORDER BY months.m`,
      [workspaceId],
    );
  }

  async anniversaries(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{ id: string; name: string; date: string; years: number }>(
      `SELECT id, trim(first_name || ' ' || last_name) AS name,
              to_char(join_date, 'YYYY-MM-DD') AS date,
              (extract(year FROM current_date) - extract(year FROM join_date))::int AS years
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active', 'on_leave')
          AND extract(year FROM join_date) < extract(year FROM current_date)
          AND to_char(join_date, 'MM-DD') BETWEEN to_char(current_date, 'MM-DD') AND to_char(current_date + 30, 'MM-DD')
        ORDER BY to_char(join_date, 'MM-DD') LIMIT 8`,
      [workspaceId],
    );
  }

  async newJoiners(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{ id: string; name: string; jobTitle: string; joinDate: string }>(
      `SELECT id, trim(first_name || ' ' || last_name) AS name, job_title AS "jobTitle",
              to_char(join_date, 'YYYY-MM-DD') AS "joinDate"
         FROM peo_employees
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'terminated'
        ORDER BY join_date DESC, created_at DESC LIMIT 6`,
      [workspaceId],
    );
  }

  async upcomingHolidays(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{ id: string; name: string; date: string; kind: string }>(
      `SELECT id, name, to_char(d, 'YYYY-MM-DD') AS date, kind
         FROM (
           SELECT id, name, kind,
                  CASE WHEN is_recurring
                    THEN CASE WHEN make_date(extract(year FROM current_date)::int,
                                             extract(month FROM holiday_date)::int,
                                             extract(day FROM holiday_date)::int) >= current_date
                         THEN make_date(extract(year FROM current_date)::int,
                                        extract(month FROM holiday_date)::int,
                                        extract(day FROM holiday_date)::int)
                         ELSE make_date(extract(year FROM current_date)::int + 1,
                                        extract(month FROM holiday_date)::int,
                                        extract(day FROM holiday_date)::int) END
                    ELSE holiday_date END AS d
             FROM peo_holidays
            WHERE workspace_id = $1 AND deleted_at IS NULL
              AND NOT (is_recurring AND extract(month FROM holiday_date) = 2 AND extract(day FROM holiday_date) = 29)
         ) upcoming
        WHERE d >= current_date
        ORDER BY d LIMIT 5`,
      [workspaceId],
    );
  }

  async recentAnnouncements(sql: SqlExecutor, workspaceId: string, departmentId: string | null) {
    return sql.query<{ id: string; title: string; priority: string; isPinned: boolean; publishedAt: string | null }>(
      `SELECT id, title, priority, is_pinned AS "isPinned", published_at AS "publishedAt"
         FROM peo_announcements
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'published'
          AND (published_at IS NULL OR published_at <= now())
          AND (expires_at IS NULL OR expires_at > now())
          AND (target_department_id IS NULL OR target_department_id = $2::uuid)
        ORDER BY is_pinned DESC, published_at DESC NULLS LAST LIMIT 4`,
      [workspaceId, departmentId],
    );
  }

  async viewerDepartment(sql: SqlExecutor, workspaceId: string, userId: string): Promise<string | null> {
    // const rows = await sql.query<{ departmentId: string | null }>(
    //   `SELECT department_id AS "departmentId" FROM peo_employees
    //     WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, userId],
    // );
    const row = await orm().findOne(PeoEmployeeRecord, {
      where: { workspaceId, userId, deletedAt: IsNull() },
    });
    return row?.departmentId ?? null;
  }
}
