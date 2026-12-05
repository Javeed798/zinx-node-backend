import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type CandidateRow = {
  id: string;
  jobId: string | null;
  jobTitle: string | null;
  fullName: string;
  email: string;
  phone: string | null;
  source: string;
  stage: string;
  status: string;
  ownerId: string | null;
  resumeSummary: string | null;
  appliedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT c.id,
         c.job_id AS "jobId",
         j.title AS "jobTitle",
         c.full_name AS "fullName",
         c.email,
         c.phone,
         c.source,
         c.stage,
         c.status,
         c.owner_id AS "ownerId",
         c.resume_summary AS "resumeSummary",
         c.applied_at AS "appliedAt",
         c.created_at AS "createdAt",
         c.updated_at AS "updatedAt"
    FROM peo_candidates c
    LEFT JOIN peo_job_postings j ON j.id = c.job_id`;

export type OwnerFilter = {
  ownerIds: readonly string[] | null;
  status?: string;
  stage?: string;
  jobId?: string;
  q?: string;
};

export class CandidateRepository {
  private where(filter: OwnerFilter, start = 1): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let i = start;
    const parts = [`c.workspace_id = $${i++}`, `c.deleted_at IS NULL`];
    params.push(undefined);
    if (filter.ownerIds !== null) {
      parts.push(`(c.owner_id IS NULL OR c.owner_id = ANY($${i++}::uuid[]))`);
      params.push(filter.ownerIds);
    }
    if (filter.status) {
      parts.push(`c.status = $${i++}`);
      params.push(filter.status);
    }
    if (filter.stage) {
      parts.push(`c.stage = $${i++}`);
      params.push(filter.stage);
    }
    if (filter.jobId) {
      parts.push(`c.job_id = $${i++}`);
      params.push(filter.jobId);
    }
    if (filter.q) {
      parts.push(`(c.full_name ILIKE $${i} OR c.email ILIKE $${i})`);
      params.push(`%${filter.q}%`);
      i++;
    }
    return { sql: parts.join(' AND '), params };
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: OwnerFilter, page: PageQuery) {
    const w = this.where(filter);
    w.params[0] = workspaceId;
    const items = await sql.query<CandidateRow>(
      `${SELECT} WHERE ${w.sql} ORDER BY c.applied_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      w.params,
    );
    const total = await sql.query<{ total: number }>(`SELECT count(*)::int AS total FROM peo_candidates c WHERE ${w.sql}`, w.params);
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<CandidateRow | null> {
    const rows = await sql.query<CandidateRow>(`${SELECT} WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, workspaceId: string, body: Omit<CandidateRow, 'id' | 'jobTitle' | 'createdAt' | 'updatedAt' | 'appliedAt'> & { appliedAt?: Date }): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_candidates (
         id, workspace_id, job_id, full_name, email, phone, source, stage, status, owner_id, resume_summary
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        workspaceId,
        body.jobId,
        body.fullName,
        body.email,
        body.phone,
        body.source,
        body.stage,
        body.status,
        body.ownerId,
        body.resumeSummary,
      ],
    );
    return id;
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Partial<CandidateRow>): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const map: [keyof CandidateRow, string][] = [
      ['jobId', 'job_id'],
      ['fullName', 'full_name'],
      ['email', 'email'],
      ['phone', 'phone'],
      ['source', 'source'],
      ['stage', 'stage'],
      ['status', 'status'],
      ['ownerId', 'owner_id'],
      ['resumeSummary', 'resume_summary'],
    ];
    for (const [key, col] of map) {
      if (patch[key] !== undefined) {
        fields.push(`${col} = $${i++}`);
        params.push(patch[key]);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(`UPDATE peo_candidates SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, params);
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, ownerIds: readonly string[] | null) {
    const rows = await sql.query<{ stage: string; count: number }>(
      `SELECT stage, count(*)::int AS count FROM peo_candidates
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
          AND ($2::uuid[] IS NULL OR owner_id IS NULL OR owner_id = ANY($2::uuid[]))
        GROUP BY stage`,
      [workspaceId, ownerIds],
    );
    const byStage: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      byStage[row.stage] = row.count;
      total += row.count;
    }
    return { total, byStage };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string): Promise<CandidateRow[]> {
    const w = this.where({ ownerIds: null });
    w.params[0] = workspaceId;
    return sql.query<CandidateRow>(`${SELECT} WHERE ${w.sql} ORDER BY c.full_name`, w.params);
  }
}
