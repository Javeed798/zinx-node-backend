import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { TransferFilter } from './transfer.repository.js';

export type ProbationRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  startDate: string;
  endDate: string;
  reviewDate: string | null;
  mentorId: string | null;
  mentorName: string | null;
  status: string;
  outcome: string | null;
  extensionDays: number;
  notes: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT p.id,
         p.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         to_char(p.start_date, 'YYYY-MM-DD') AS "startDate",
         to_char(p.end_date, 'YYYY-MM-DD') AS "endDate",
         to_char(p.review_date, 'YYYY-MM-DD') AS "reviewDate",
         p.mentor_id AS "mentorId",
         trim(m.first_name || ' ' || m.last_name) AS "mentorName",
         p.status,
         p.outcome,
         p.extension_days AS "extensionDays",
         p.notes,
         p.created_by AS "createdBy",
         p.created_at AS "createdAt",
         p.updated_at AS "updatedAt"
    FROM peo_probations p
    JOIN peo_employees e ON e.id = p.employee_id
    LEFT JOIN peo_employees m ON m.id = p.mentor_id`;

export class ProbationRepository {
  private where(filter: TransferFilter, start = 1): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let i = start;
    const parts = [`p.workspace_id = $${i++}`, `p.deleted_at IS NULL`];
    params.push(undefined);
    if (filter.employeeIds !== null) {
      parts.push(`p.employee_id = ANY($${i++}::uuid[])`);
      params.push(filter.employeeIds);
    }
    if (filter.status) {
      parts.push(`p.status = $${i++}`);
      params.push(filter.status);
    }
    if (filter.q) {
      parts.push(`(e.first_name ILIKE $${i} OR e.last_name ILIKE $${i})`);
      params.push(`%${filter.q}%`);
      i++;
    }
    return { sql: parts.join(' AND '), params };
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: TransferFilter, page: PageQuery) {
    const w = this.where(filter);
    w.params[0] = workspaceId;
    const items = await sql.query<ProbationRow>(
      `${SELECT} WHERE ${w.sql} ORDER BY p.end_date ASC, p.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      w.params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_probations p JOIN peo_employees e ON e.id = p.employee_id WHERE ${w.sql}`,
      w.params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ProbationRow | null> {
    const rows = await sql.query<ProbationRow>(`${SELECT} WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    workspaceId: string,
    input: {
      employeeId: string;
      startDate: string;
      endDate: string;
      reviewDate: string | null;
      mentorId: string | null;
      notes: string | null;
      createdBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_probations (
         id, workspace_id, employee_id, start_date, end_date, review_date, mentor_id, notes, status, created_by
       ) VALUES ($1,$2,$3,$4::date,$5::date,$6::date,$7,$8,'active',$9)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.startDate,
        input.endDate,
        input.reviewDate,
        input.mentorId,
        input.notes,
        input.createdBy,
      ],
    );
    return id;
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: Partial<{
      startDate: string;
      endDate: string;
      reviewDate: string | null;
      mentorId: string | null;
      notes: string | null;
      outcome: string | null;
    }>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const set = (col: string, val: unknown, cast = '') => {
      fields.push(`${col} = $${i++}${cast}`);
      params.push(val);
    };
    if (patch.startDate !== undefined) set('start_date', patch.startDate, '::date');
    if (patch.endDate !== undefined) set('end_date', patch.endDate, '::date');
    if (patch.reviewDate !== undefined) set('review_date', patch.reviewDate, '::date');
    if (patch.mentorId !== undefined) set('mentor_id', patch.mentorId);
    if (patch.notes !== undefined) set('notes', patch.notes);
    if (patch.outcome !== undefined) set('outcome', patch.outcome);
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_probations SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async setStatus(sql: SqlExecutor, id: string, from: readonly string[], to: string, outcome: string | null): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_probations SET status = $2, outcome = COALESCE($3, outcome), updated_at = now()
        WHERE id = $1 AND status = ANY($4::text[]) AND deleted_at IS NULL RETURNING id`,
      [id, to, outcome, from],
    );
    return rows.length > 0;
  }

  async extend(sql: SqlExecutor, id: string, days: number): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_probations
          SET end_date = end_date + ($2::int * interval '1 day'),
              extension_days = extension_days + $2,
              status = 'extended',
              updated_at = now()
        WHERE id = $1 AND status IN ('active','extended') AND deleted_at IS NULL
        RETURNING id`,
      [id, days],
    );
    return rows.length > 0;
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const rows = await sql.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM peo_probations
        WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR employee_id = ANY($2::uuid[]))
        GROUP BY status`,
      [workspaceId, employeeIds],
    );
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      byStatus[row.status] = row.count;
      total += row.count;
    }
    const endingSoon = await sql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM peo_probations
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active','extended')
          AND end_date <= (current_date + interval '30 days')
          AND ($2::uuid[] IS NULL OR employee_id = ANY($2::uuid[]))`,
      [workspaceId, employeeIds],
    );
    return { total, byStatus, active: (byStatus.active ?? 0) + (byStatus.extended ?? 0), endingSoon: endingSoon[0]?.count ?? 0 };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string): Promise<ProbationRow[]> {
    const w = this.where({ employeeIds: null });
    w.params[0] = workspaceId;
    return sql.query<ProbationRow>(`${SELECT} WHERE ${w.sql} ORDER BY p.end_date`, w.params);
  }
}
