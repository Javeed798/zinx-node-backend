import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type OvertimeRequestRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  avatarUrl: string | null;
  workDate: string;
  minutes: number;
  approvedMinutes: number | null;
  reason: string;
  status: string;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
  /** What the clock actually recorded for that day (overtime beyond the threshold). */
  recordedMinutes: number;
};

export type OvertimeSummaryRow = {
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  thresholdMinutes: number;
  recordedMinutes: number;
  daysOver: number;
  approvedMinutes: number;
  pendingMinutes: number;
};

export type OvertimeAlertRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  workDate: string;
  overtimeMinutes: number;
  thresholdMinutes: number;
  notified: boolean;
  createdAt: Date;
};

const SELECT = `
  SELECT o.id,
         o.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         e.avatar_url AS "avatarUrl",
         to_char(o.work_date, 'YYYY-MM-DD') AS "workDate",
         o.minutes,
         o.approved_minutes AS "approvedMinutes",
         o.reason,
         o.status,
         o.reviewed_at AS "reviewedAt",
         o.review_note AS "reviewNote",
         o.created_at AS "createdAt",
         coalesce((SELECT (r.overtime_seconds / 60)::int FROM peo_attendance_records r
                    WHERE r.employee_id = o.employee_id AND r.work_date = o.work_date), 0) AS "recordedMinutes"
    FROM peo_overtime_requests o
    JOIN peo_employees e ON e.id = o.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id`;

export type OvertimeStats = { pendingCount: number; pendingMinutes: number; approvedMinutes: number };

export class OvertimeRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ids: readonly string[] | null; status?: string; employeeId?: string; from?: string; to?: string },
    page: PageQuery,
  ): Promise<{ items: OvertimeRequestRow[]; total: number; stats: OvertimeStats }> {
    const where = `
      WHERE o.workspace_id = $1
        AND ($2::uuid[] IS NULL OR o.employee_id = ANY($2::uuid[]))
        AND ($3::text IS NULL OR o.status = $3)
        AND ($4::uuid IS NULL OR o.employee_id = $4)
        AND ($5::date IS NULL OR o.work_date >= $5::date)
        AND ($6::date IS NULL OR o.work_date <= $6::date)`;
    const params = [
      workspaceId,
      filter.ids,
      filter.status ?? null,
      filter.employeeId ?? null,
      filter.from ?? null,
      filter.to ?? null,
    ];
    const items = await sql.query<OvertimeRequestRow>(
      `${SELECT} ${where}
        ORDER BY (o.status = 'pending') DESC, o.work_date DESC, o.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const [t] = await sql.query<{ total: number } & OvertimeStats>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE o.status = 'pending')::int AS "pendingCount",
              coalesce(sum(o.minutes) FILTER (WHERE o.status = 'pending'), 0)::int AS "pendingMinutes",
              coalesce(sum(coalesce(o.approved_minutes, o.minutes)) FILTER (WHERE o.status = 'approved'), 0)::int AS "approvedMinutes"
         FROM peo_overtime_requests o ${where}`,
      params,
    );
    return {
      items,
      total: t?.total ?? 0,
      stats: { pendingCount: t?.pendingCount ?? 0, pendingMinutes: t?.pendingMinutes ?? 0, approvedMinutes: t?.approvedMinutes ?? 0 },
    };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<OvertimeRequestRow | null> {
    const rows = await sql.query<OvertimeRequestRow>(`${SELECT} WHERE o.workspace_id = $1 AND o.id = $2`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async liveRequestExists(sql: SqlExecutor, employeeId: string, workDate: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_overtime_requests
        WHERE employee_id = $1 AND work_date = $2::date AND status IN ('pending', 'approved')`,
      [employeeId, workDate],
    );
    return rows.length > 0;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      workDate: string;
      minutes: number;
      reason: string;
      requestedBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_overtime_requests (id, workspace_id, employee_id, work_date, minutes, reason, requested_by)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7)`,
      [id, input.workspaceId, input.employeeId, input.workDate, input.minutes, input.reason, input.requestedBy],
    );
    return id;
  }

  async decide(
    sql: SqlExecutor,
    id: string,
    status: 'approved' | 'rejected' | 'cancelled',
    userId: string,
    approvedMinutes: number | null,
    note: string | null,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_overtime_requests
          SET status = $2, reviewed_by = $3, reviewed_at = now(), approved_minutes = $4,
              review_note = $5, updated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id`,
      [id, status, userId, approvedMinutes, note],
    );
    return rows.length > 0;
  }

  async summary(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    from: string,
    to: string,
  ): Promise<OvertimeSummaryRow[]> {
    return sql.query<OvertimeSummaryRow>(
      `SELECT e.id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              d.name AS "departmentName",
              e.overtime_threshold_minutes AS "thresholdMinutes",
              coalesce((SELECT sum(r.overtime_seconds) / 60 FROM peo_attendance_records r
                         WHERE r.employee_id = e.id AND r.work_date BETWEEN $3::date AND $4::date), 0)::int
                AS "recordedMinutes",
              coalesce((SELECT count(*) FROM peo_attendance_records r
                         WHERE r.employee_id = e.id AND r.work_date BETWEEN $3::date AND $4::date
                           AND r.overtime_seconds > 0), 0)::int AS "daysOver",
              coalesce((SELECT sum(coalesce(o.approved_minutes, o.minutes)) FROM peo_overtime_requests o
                         WHERE o.employee_id = e.id AND o.status = 'approved'
                           AND o.work_date BETWEEN $3::date AND $4::date), 0)::int AS "approvedMinutes",
              coalesce((SELECT sum(o.minutes) FROM peo_overtime_requests o
                         WHERE o.employee_id = e.id AND o.status = 'pending'
                           AND o.work_date BETWEEN $3::date AND $4::date), 0)::int AS "pendingMinutes"
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active', 'on_leave')
          AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
        ORDER BY 5 DESC, lower(e.first_name)`,
      [workspaceId, ids, from, to],
    );
  }

  async alerts(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    page: PageQuery,
  ): Promise<{ items: OvertimeAlertRow[]; total: number }> {
    const where = `WHERE a.workspace_id = $1 AND ($2::uuid[] IS NULL OR a.employee_id = ANY($2::uuid[]))`;
    const items = await sql.query<OvertimeAlertRow>(
      `SELECT a.id,
              a.employee_id AS "employeeId",
              trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              to_char(a.work_date, 'YYYY-MM-DD') AS "workDate",
              a.overtime_minutes AS "overtimeMinutes",
              a.threshold_minutes AS "thresholdMinutes",
              a.notified,
              a.created_at AS "createdAt"
         FROM peo_overtime_alerts a
         JOIN peo_employees e ON e.id = a.employee_id
         ${where}
        ORDER BY a.work_date DESC, a.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      [workspaceId, ids],
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_overtime_alerts a ${where}`,
      [workspaceId, ids],
    );
    return { items, total: total[0]?.total ?? 0 };
  }
}
