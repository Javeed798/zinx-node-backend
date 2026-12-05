import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { TransferFilter } from './transfer.repository.js';

export type PromotionRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  fromDesignationId: string | null;
  fromDesignationName: string | null;
  toDesignationId: string;
  toDesignationName: string | null;
  effectiveDate: string;
  payChangePct: number | null;
  justification: string;
  status: string;
  requestedBy: string;
  reviewedBy: string | null;
  reviewNote: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT p.id,
         p.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         p.from_designation_id AS "fromDesignationId",
         fd.name AS "fromDesignationName",
         p.to_designation_id AS "toDesignationId",
         td.name AS "toDesignationName",
         to_char(p.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
         p.pay_change_pct AS "payChangePct",
         p.justification,
         p.status,
         p.requested_by AS "requestedBy",
         p.reviewed_by AS "reviewedBy",
         p.review_note AS "reviewNote",
         p.reviewed_at AS "reviewedAt",
         p.created_at AS "createdAt",
         p.updated_at AS "updatedAt"
    FROM peo_promotions p
    JOIN peo_employees e ON e.id = p.employee_id
    LEFT JOIN cfg_options fd ON fd.id = p.from_designation_id
    LEFT JOIN cfg_options td ON td.id = p.to_designation_id`;

export class PromotionRepository {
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
      parts.push(`(e.first_name ILIKE $${i} OR e.last_name ILIKE $${i} OR p.justification ILIKE $${i})`);
      params.push(`%${filter.q}%`);
      i++;
    }
    if (filter.from) {
      parts.push(`p.effective_date >= $${i++}::date`);
      params.push(filter.from);
    }
    if (filter.to) {
      parts.push(`p.effective_date <= $${i++}::date`);
      params.push(filter.to);
    }
    return { sql: parts.join(' AND '), params };
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: TransferFilter, page: PageQuery) {
    const w = this.where(filter);
    w.params[0] = workspaceId;
    const items = await sql.query<PromotionRow>(
      `${SELECT} WHERE ${w.sql}
        ORDER BY (p.status = 'pending') DESC, p.effective_date DESC, p.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      w.params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_promotions p JOIN peo_employees e ON e.id = p.employee_id WHERE ${w.sql}`,
      w.params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<PromotionRow | null> {
    const rows = await sql.query<PromotionRow>(`${SELECT} WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`, [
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
      fromDesignationId: string | null;
      toDesignationId: string;
      effectiveDate: string;
      payChangePct: number | null;
      justification: string;
      requestedBy: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_promotions (
         id, workspace_id, employee_id, from_designation_id, to_designation_id,
         effective_date, pay_change_pct, justification, status, requested_by
       ) VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,'draft',$9)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.fromDesignationId,
        input.toDesignationId,
        input.effectiveDate,
        input.payChangePct,
        input.justification,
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
      fromDesignationId: string | null;
      toDesignationId: string;
      effectiveDate: string;
      payChangePct: number | null;
      justification: string;
    }>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    if (patch.fromDesignationId !== undefined) {
      fields.push(`from_designation_id = $${i++}`);
      params.push(patch.fromDesignationId);
    }
    if (patch.toDesignationId !== undefined) {
      fields.push(`to_designation_id = $${i++}`);
      params.push(patch.toDesignationId);
    }
    if (patch.effectiveDate !== undefined) {
      fields.push(`effective_date = $${i++}::date`);
      params.push(patch.effectiveDate);
    }
    if (patch.payChangePct !== undefined) {
      fields.push(`pay_change_pct = $${i++}`);
      params.push(patch.payChangePct);
    }
    if (patch.justification !== undefined) {
      fields.push(`justification = $${i++}`);
      params.push(patch.justification);
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_promotions SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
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
      `UPDATE peo_promotions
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
      `SELECT status, count(*)::int AS count FROM peo_promotions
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
    return { total, byStatus, pending: byStatus.pending ?? 0 };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null): Promise<PromotionRow[]> {
    const w = this.where({ employeeIds });
    w.params[0] = workspaceId;
    return sql.query<PromotionRow>(`${SELECT} WHERE ${w.sql} ORDER BY p.effective_date DESC`, w.params);
  }
}
