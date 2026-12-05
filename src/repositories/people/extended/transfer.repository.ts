import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type TransferRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  fromDepartmentId: string | null;
  fromDepartmentName: string | null;
  toDepartmentId: string;
  toDepartmentName: string | null;
  fromLocationId: string | null;
  fromLocationName: string | null;
  toLocationId: string | null;
  toLocationName: string | null;
  effectiveDate: string;
  reason: string;
  status: string;
  requestedBy: string;
  reviewedBy: string | null;
  reviewNote: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT t.id,
         t.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         t.from_department_id AS "fromDepartmentId",
         fd.name AS "fromDepartmentName",
         t.to_department_id AS "toDepartmentId",
         td.name AS "toDepartmentName",
         t.from_location_id AS "fromLocationId",
         fl.name AS "fromLocationName",
         t.to_location_id AS "toLocationId",
         tl.name AS "toLocationName",
         to_char(t.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
         t.reason,
         t.status,
         t.requested_by AS "requestedBy",
         t.reviewed_by AS "reviewedBy",
         t.review_note AS "reviewNote",
         t.reviewed_at AS "reviewedAt",
         t.created_at AS "createdAt",
         t.updated_at AS "updatedAt"
    FROM peo_transfers t
    JOIN peo_employees e ON e.id = t.employee_id
    LEFT JOIN cfg_options fd ON fd.id = t.from_department_id
    LEFT JOIN cfg_options td ON td.id = t.to_department_id
    LEFT JOIN peo_locations fl ON fl.id = t.from_location_id
    LEFT JOIN peo_locations tl ON tl.id = t.to_location_id`;

export type TransferFilter = {
  employeeIds: readonly string[] | null;
  status?: string;
  q?: string;
  from?: string;
  to?: string;
};

export class TransferRepository {
  private where(filter: TransferFilter, start = 1): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let i = start;
    const parts = [`t.workspace_id = $${i++}`, `t.deleted_at IS NULL`];
    params.push(undefined);
    if (filter.employeeIds !== null) {
      parts.push(`t.employee_id = ANY($${i++}::uuid[])`);
      params.push(filter.employeeIds);
    }
    if (filter.status) {
      parts.push(`t.status = $${i++}`);
      params.push(filter.status);
    }
    if (filter.q) {
      parts.push(`(e.first_name ILIKE $${i} OR e.last_name ILIKE $${i} OR t.reason ILIKE $${i})`);
      params.push(`%${filter.q}%`);
      i++;
    }
    if (filter.from) {
      parts.push(`t.effective_date >= $${i++}::date`);
      params.push(filter.from);
    }
    if (filter.to) {
      parts.push(`t.effective_date <= $${i++}::date`);
      params.push(filter.to);
    }
    return { sql: parts.join(' AND '), params };
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: TransferFilter,
    page: PageQuery,
  ): Promise<{ items: TransferRow[]; total: number }> {
    const w = this.where(filter);
    w.params[0] = workspaceId;
    const items = await sql.query<TransferRow>(
      `${SELECT} WHERE ${w.sql}
        ORDER BY (t.status = 'pending') DESC, t.effective_date DESC, t.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      w.params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_transfers t JOIN peo_employees e ON e.id = t.employee_id WHERE ${w.sql}`,
      w.params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<TransferRow | null> {
    const rows = await sql.query<TransferRow>(`${SELECT} WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`, [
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
      fromDepartmentId: string | null;
      toDepartmentId: string;
      fromLocationId: string | null;
      toLocationId: string | null;
      effectiveDate: string;
      reason: string;
      requestedBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_transfers (
         id, workspace_id, employee_id, from_department_id, to_department_id,
         from_location_id, to_location_id, effective_date, reason, status, requested_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,'draft',$10)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.fromDepartmentId,
        input.toDepartmentId,
        input.fromLocationId,
        input.toLocationId,
        input.effectiveDate,
        input.reason,
        input.requestedBy,
      ],
    );
    return id;
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: Partial<{
      fromDepartmentId: string | null;
      toDepartmentId: string;
      fromLocationId: string | null;
      toLocationId: string | null;
      effectiveDate: string;
      reason: string;
    }>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const map: Record<string, unknown> = {
      fromDepartmentId: patch.fromDepartmentId,
      toDepartmentId: patch.toDepartmentId,
      fromLocationId: patch.fromLocationId,
      toLocationId: patch.toLocationId,
      effectiveDate: patch.effectiveDate,
      reason: patch.reason,
    };
    const cols: Record<string, string> = {
      fromDepartmentId: 'from_department_id',
      toDepartmentId: 'to_department_id',
      fromLocationId: 'from_location_id',
      toLocationId: 'to_location_id',
      effectiveDate: 'effective_date',
      reason: 'reason',
    };
    for (const [key, col] of Object.entries(cols)) {
      if (map[key] !== undefined) {
        fields.push(`${col} = $${i++}${key === 'effectiveDate' ? '::date' : ''}`);
        params.push(map[key]);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_transfers SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async setStatus(
    sql: SqlExecutor,
    id: string,
    from: readonly string[],
    to: string,
    reviewerId: string | null,
    note: string | null,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_transfers
          SET status = $2,
              reviewed_by = COALESCE($3, reviewed_by),
              review_note = COALESCE($4, review_note),
              reviewed_at = CASE WHEN $3 IS NOT NULL THEN now() ELSE reviewed_at END,
              updated_at = now()
        WHERE id = $1 AND status = ANY($5::text[]) AND deleted_at IS NULL
        RETURNING id`,
      [id, to, reviewerId, note, from],
    );
    return rows.length > 0;
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const rows = await sql.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count
         FROM peo_transfers
        WHERE workspace_id = $1 AND deleted_at IS NULL
          AND ($2::uuid[] IS NULL OR employee_id = ANY($2::uuid[]))
        GROUP BY status`,
      [workspaceId, employeeIds],
    );
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      byStatus[row.status] = row.count;
      total += row.count;
    }
    return { total, byStatus, pending: byStatus.pending ?? 0 };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null): Promise<TransferRow[]> {
    const w = this.where({ employeeIds });
    w.params[0] = workspaceId;
    return sql.query<TransferRow>(`${SELECT} WHERE ${w.sql} ORDER BY t.effective_date DESC`, w.params);
  }
}
