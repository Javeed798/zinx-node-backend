import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type CorrectionRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  dates: string[];
  isBulk: boolean;
  startTime: string | null;
  endTime: string | null;
  reason: string;
  status: string;
  requestedBy: string;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  device: string | null;
  geo: string | null;
  createdAt: Date;
};

const SELECT = `
  SELECT c.id,
         c.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         ARRAY(SELECT to_char(x, 'YYYY-MM-DD') FROM unnest(c.dates) AS x ORDER BY x) AS dates,
         cardinality(c.dates) > 1 AS "isBulk",
         to_char(c.start_time, 'HH24:MI') AS "startTime",
         to_char(c.end_time, 'HH24:MI') AS "endTime",
         c.reason,
         c.status,
         c.requested_by AS "requestedBy",
         c.reviewed_by AS "reviewedBy",
         c.reviewed_at AS "reviewedAt",
         c.review_note AS "reviewNote",
         c.device,
         c.geo,
         c.created_at AS "createdAt"
    FROM peo_attendance_corrections c
    JOIN peo_employees e ON e.id = c.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id`;

export class CorrectionRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ids: readonly string[] | null; status?: string; employeeId?: string },
    page: PageQuery,
  ): Promise<{ items: CorrectionRow[]; total: number }> {
    const where = `
      WHERE c.workspace_id = $1
        AND ($2::uuid[] IS NULL OR c.employee_id = ANY($2::uuid[]))
        AND ($3::text IS NULL OR c.status = $3)
        AND ($4::uuid IS NULL OR c.employee_id = $4)`;
    const params = [workspaceId, filter.ids, filter.status ?? null, filter.employeeId ?? null];
    const items = await sql.query<CorrectionRow>(
      `${SELECT} ${where} ORDER BY (c.status = 'pending') DESC, c.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_attendance_corrections c ${where}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<CorrectionRow | null> {
    const rows = await sql.query<CorrectionRow>(`${SELECT} WHERE c.workspace_id = $1 AND c.id = $2`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      dates: string[];
      startTime: string | null;
      endTime: string | null;
      reason: string;
      requestedBy: string;
      device: string | null;
      geo: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_attendance_corrections
         (id, workspace_id, employee_id, dates, start_time, end_time, reason, requested_by, device, geo)
       VALUES ($1, $2, $3, $4::date[], $5::time, $6::time, $7, $8, $9, $10)`,
      [
        id,
        input.workspaceId,
        input.employeeId,
        input.dates,
        input.startTime,
        input.endTime,
        input.reason,
        input.requestedBy,
        input.device,
        input.geo,
      ],
    );
    return id;
  }

  async decide(
    sql: SqlExecutor,
    id: string,
    status: 'approved' | 'rejected' | 'cancelled',
    reviewerUserId: string,
    note: string | null,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_attendance_corrections
          SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, updated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id`,
      [id, status, reviewerUserId, note],
    );
    return rows.length > 0;
  }
}
