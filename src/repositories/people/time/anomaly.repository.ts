import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type AnomalyRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  avatarUrl: string | null;
  workDate: string;
  kind: string;
  severity: string;
  description: string;
  isAuto: boolean;
  detectedAt: Date;
  resolved: boolean;
  resolvedAt: Date | null;
  resolutionNote: string | null;
};

const SELECT = `
  SELECT a.id,
         a.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         e.avatar_url AS "avatarUrl",
         to_char(a.work_date, 'YYYY-MM-DD') AS "workDate",
         a.kind,
         a.severity,
         a.description,
         a.is_auto AS "isAuto",
         a.detected_at AS "detectedAt",
         a.resolved,
         a.resolved_at AS "resolvedAt",
         a.resolution_note AS "resolutionNote"
    FROM peo_attendance_anomalies a
    JOIN peo_employees e ON e.id = a.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id`;

export type AnomalyFilter = {
  ids: readonly string[] | null;
  employeeId?: string;
  kind?: string;
  resolved?: boolean;
  from?: string;
  to?: string;
};

export class AnomalyRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: AnomalyFilter,
    page: PageQuery,
  ): Promise<{ items: AnomalyRow[]; total: number }> {
    const where = `
      WHERE a.workspace_id = $1
        AND ($2::uuid[] IS NULL OR a.employee_id = ANY($2::uuid[]))
        AND ($3::uuid IS NULL OR a.employee_id = $3)
        AND ($4::text IS NULL OR a.kind = $4)
        AND ($5::boolean IS NULL OR a.resolved = $5)
        AND ($6::date IS NULL OR a.work_date >= $6::date)
        AND ($7::date IS NULL OR a.work_date <= $7::date)`;
    const params = [
      workspaceId,
      filter.ids,
      filter.employeeId ?? null,
      filter.kind ?? null,
      filter.resolved ?? null,
      filter.from ?? null,
      filter.to ?? null,
    ];
    const items = await sql.query<AnomalyRow>(
      `${SELECT} ${where}
        ORDER BY a.resolved, a.work_date DESC, a.detected_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_attendance_anomalies a ${where}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<AnomalyRow | null> {
    const rows = await sql.query<AnomalyRow>(`${SELECT} WHERE a.workspace_id = $1 AND a.id = $2`, [workspaceId, id]);
    return rows[0] ?? null;
  }

  async insertManual(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      workDate: string;
      kind: string;
      severity: string;
      description: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_attendance_anomalies (id, workspace_id, employee_id, work_date, kind, severity, description)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7)`,
      [id, input.workspaceId, input.employeeId, input.workDate, input.kind, input.severity, input.description],
    );
    return id;
  }

  /** Idempotent: a second scan of the same day never duplicates a finding. */
  async upsertAuto(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      workDate: string;
      kind: string;
      severity: string;
      description: string;
    },
  ): Promise<{ created: boolean }> {
    const rows = await sql.query<{ created: boolean }>(
      `INSERT INTO peo_attendance_anomalies
         (id, workspace_id, employee_id, work_date, kind, severity, description, is_auto)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, true)
       ON CONFLICT (employee_id, work_date, kind) WHERE is_auto DO UPDATE
         SET severity = CASE WHEN peo_attendance_anomalies.resolved THEN peo_attendance_anomalies.severity
                             ELSE EXCLUDED.severity END,
             description = CASE WHEN peo_attendance_anomalies.resolved THEN peo_attendance_anomalies.description
                                ELSE EXCLUDED.description END
       RETURNING (xmax = 0) AS created`,
      [randomUUID(), input.workspaceId, input.employeeId, input.workDate, input.kind, input.severity, input.description],
    );
    return { created: rows[0]?.created ?? false };
  }

  /** Auto findings whose cause disappeared (e.g. a correction was approved) close themselves. */
  async autoResolveExcept(
    sql: SqlExecutor,
    employeeId: string,
    workDate: string,
    keepKinds: readonly string[],
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_anomalies
          SET resolved = true, resolved_at = now(), resolution_note = 'No longer applies after the record changed'
        WHERE employee_id = $1 AND work_date = $2::date AND is_auto AND NOT resolved
          AND kind <> ALL($3::text[])
          AND kind IN ('late_arrival', 'early_departure', 'missed_punch', 'excessive_break', 'long_session', 'overtime')`,
      [employeeId, workDate, keepKinds],
    );
  }

  async setResolved(
    sql: SqlExecutor,
    id: string,
    resolved: boolean,
    userId: string,
    note: string | null,
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_anomalies
          SET resolved = $2,
              resolved_at = CASE WHEN $2 THEN now() END,
              resolved_by = CASE WHEN $2 THEN $3::uuid END,
              resolution_note = CASE WHEN $2 THEN $4 END
        WHERE id = $1`,
      [id, resolved, userId, note],
    );
  }

  async lateDaysSince(sql: SqlExecutor, employeeId: string, from: string, to: string): Promise<number> {
    const rows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_attendance_records
        WHERE employee_id = $1 AND work_date BETWEEN $2::date AND $3::date AND late_arrival_minutes > 0`,
      [employeeId, from, to],
    );
    return rows[0]?.total ?? 0;
  }

  /** Employees who were expected on `date` but never clocked in. */
  async absentOn(
    sql: SqlExecutor,
    workspaceId: string,
    date: string,
  ): Promise<{ employeeId: string }[]> {
    return sql.query<{ employeeId: string }>(
      `SELECT e.id AS "employeeId"
         FROM peo_employees e
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'active'
          AND e.join_date <= $2::date
          AND NOT EXISTS (
            SELECT 1 FROM peo_leave_requests l
             WHERE l.employee_id = e.id AND l.status = 'approved'
               AND $2::date BETWEEN l.start_date AND l.end_date)
          AND NOT EXISTS (
            SELECT 1 FROM peo_attendance_records r
             WHERE r.employee_id = e.id AND r.work_date = $2::date
               AND (r.status IN ('leave', 'holiday', 'weekend')
                    OR EXISTS (SELECT 1 FROM peo_attendance_sessions s WHERE s.record_id = r.id)))`,
      [workspaceId, date],
    );
  }
}
