import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type OfferRow = {
  id: string;
  candidateId: string;
  candidateName: string;
  jobId: string | null;
  jobTitle: string | null;
  salary: number;
  currency: string;
  startDate: string;
  expiryDate: string | null;
  status: string;
  letterBody: string | null;
  sentAt: Date | null;
  respondedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT o.id,
         o.candidate_id AS "candidateId",
         c.full_name AS "candidateName",
         o.job_id AS "jobId",
         j.title AS "jobTitle",
         o.salary,
         o.currency,
         to_char(o.start_date, 'YYYY-MM-DD') AS "startDate",
         to_char(o.expiry_date, 'YYYY-MM-DD') AS "expiryDate",
         o.status,
         o.letter_body AS "letterBody",
         o.sent_at AS "sentAt",
         o.responded_at AS "respondedAt",
         o.created_by AS "createdBy",
         o.created_at AS "createdAt",
         o.updated_at AS "updatedAt"
    FROM peo_offers o
    JOIN peo_candidates c ON c.id = o.candidate_id
    LEFT JOIN peo_job_postings j ON j.id = o.job_id`;

export class OfferRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { creatorIds: readonly string[] | null; status?: string; jobId?: string },
    page: PageQuery,
  ) {
    const params: unknown[] = [workspaceId, filter.creatorIds, filter.status ?? null, filter.jobId ?? null];
    const where = `
      o.workspace_id = $1 AND o.deleted_at IS NULL
      AND ($2::uuid[] IS NULL OR o.created_by = ANY($2::uuid[]))
      AND ($3::text IS NULL OR o.status = $3)
      AND ($4::uuid IS NULL OR o.job_id = $4)`;
    const items = await sql.query<OfferRow>(
      `${SELECT} WHERE ${where} ORDER BY o.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(`SELECT count(*)::int AS total FROM peo_offers o WHERE ${where}`, params);
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<OfferRow | null> {
    const rows = await sql.query<OfferRow>(`${SELECT} WHERE o.workspace_id = $1 AND o.id = $2 AND o.deleted_at IS NULL`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    workspaceId: string,
    createdBy: string,
    body: {
      candidateId: string;
      jobId: string | null;
      salary: number;
      currency: string;
      startDate: string;
      expiryDate: string | null;
      letterBody: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_offers (
         id, workspace_id, candidate_id, job_id, salary, currency, start_date, expiry_date, letter_body, status, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,'draft',$10)`,
      [
        id,
        workspaceId,
        body.candidateId,
        body.jobId,
        body.salary,
        body.currency,
        body.startDate,
        body.expiryDate,
        body.letterBody,
        createdBy,
      ],
    );
    return id;
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: Partial<{
      jobId: string | null;
      salary: number;
      currency: string;
      startDate: string;
      expiryDate: string | null;
      letterBody: string | null;
      status: string;
      sentAt: Date | null;
      respondedAt: Date | null;
    }>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const map: [string, string, boolean][] = [
      ['jobId', 'job_id', false],
      ['salary', 'salary', false],
      ['currency', 'currency', false],
      ['startDate', 'start_date', true],
      ['expiryDate', 'expiry_date', true],
      ['letterBody', 'letter_body', false],
      ['status', 'status', false],
      ['sentAt', 'sent_at', false],
      ['respondedAt', 'responded_at', false],
    ];
    for (const [key, col, date] of map) {
      if (patch[key as keyof typeof patch] !== undefined) {
        fields.push(`${col} = $${i++}${date ? '::date' : ''}`);
        params.push(patch[key as keyof typeof patch]);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(`UPDATE peo_offers SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, params);
  }

  async setStatus(sql: SqlExecutor, id: string, from: readonly string[], to: string, extras?: { sent?: boolean; responded?: boolean }): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_offers
          SET status = $2,
              sent_at = CASE WHEN $3 THEN now() ELSE sent_at END,
              responded_at = CASE WHEN $4 THEN now() ELSE responded_at END,
              updated_at = now()
        WHERE id = $1 AND status = ANY($5::text[]) AND deleted_at IS NULL
        RETURNING id`,
      [id, to, extras?.sent ?? false, extras?.responded ?? false, from],
    );
    return rows.length > 0;
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, creatorIds: readonly string[] | null) {
    const rows = await sql.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM peo_offers
        WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR created_by = ANY($2::uuid[]))
        GROUP BY status`,
      [workspaceId, creatorIds],
    );
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      byStatus[row.status] = row.count;
      total += row.count;
    }
    return { total, byStatus, pending: (byStatus.draft ?? 0) + (byStatus.sent ?? 0) };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string): Promise<OfferRow[]> {
    return sql.query<OfferRow>(`${SELECT} WHERE o.workspace_id = $1 AND o.deleted_at IS NULL ORDER BY o.created_at DESC`, [workspaceId]);
  }
}
