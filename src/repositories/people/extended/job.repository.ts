import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type JobRow = {
  id: string;
  title: string;
  departmentId: string | null;
  departmentName: string | null;
  locationText: string | null;
  employmentType: string;
  status: string;
  description: string;
  requirements: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: string;
  openings: number;
  publishedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT j.id,
         j.title,
         j.department_id AS "departmentId",
         d.name AS "departmentName",
         j.location_text AS "locationText",
         j.employment_type AS "employmentType",
         j.status,
         j.description,
         j.requirements,
         j.salary_min AS "salaryMin",
         j.salary_max AS "salaryMax",
         j.currency,
         j.openings,
         j.published_at AS "publishedAt",
         j.created_by AS "createdBy",
         j.created_at AS "createdAt",
         j.updated_at AS "updatedAt"
    FROM peo_job_postings j
    LEFT JOIN cfg_options d ON d.id = j.department_id`;

export type RecruitCreatorFilter = {
  creatorIds: readonly string[] | null;
  status?: string;
  q?: string;
};

export class JobRepository {
  private where(filter: RecruitCreatorFilter, start = 1): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let i = start;
    const parts = [`j.workspace_id = $${i++}`, `j.deleted_at IS NULL`];
    params.push(undefined);
    if (filter.creatorIds !== null) {
      parts.push(`j.created_by = ANY($${i++}::uuid[])`);
      params.push(filter.creatorIds);
    }
    if (filter.status) {
      parts.push(`j.status = $${i++}`);
      params.push(filter.status);
    }
    if (filter.q) {
      parts.push(`(j.title ILIKE $${i} OR j.description ILIKE $${i})`);
      params.push(`%${filter.q}%`);
      i++;
    }
    return { sql: parts.join(' AND '), params };
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: RecruitCreatorFilter, page: PageQuery) {
    const w = this.where(filter);
    w.params[0] = workspaceId;
    const items = await sql.query<JobRow>(
      `${SELECT} WHERE ${w.sql} ORDER BY (j.status = 'open') DESC, j.updated_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      w.params,
    );
    const total = await sql.query<{ total: number }>(`SELECT count(*)::int AS total FROM peo_job_postings j WHERE ${w.sql}`, w.params);
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<JobRow | null> {
    const rows = await sql.query<JobRow>(`${SELECT} WHERE j.workspace_id = $1 AND j.id = $2 AND j.deleted_at IS NULL`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, workspaceId: string, createdBy: string, body: CreateJobInput): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_job_postings (
         id, workspace_id, title, department_id, location_text, employment_type,
         description, requirements, salary_min, salary_max, currency, openings, status, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'draft',$13)`,
      [
        id,
        workspaceId,
        body.title,
        body.departmentId,
        body.locationText,
        body.employmentType,
        body.description,
        body.requirements,
        body.salaryMin,
        body.salaryMax,
        body.currency,
        body.openings,
        createdBy,
      ],
    );
    return id;
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, body: Partial<CreateJobInput>): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const map: [keyof CreateJobInput, string][] = [
      ['title', 'title'],
      ['departmentId', 'department_id'],
      ['locationText', 'location_text'],
      ['employmentType', 'employment_type'],
      ['description', 'description'],
      ['requirements', 'requirements'],
      ['salaryMin', 'salary_min'],
      ['salaryMax', 'salary_max'],
      ['currency', 'currency'],
      ['openings', 'openings'],
    ];
    for (const [key, col] of map) {
      if (body[key] !== undefined) {
        fields.push(`${col} = $${i++}`);
        params.push(body[key]);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_job_postings SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async setStatus(sql: SqlExecutor, id: string, from: readonly string[], to: string, publish = false): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_job_postings
          SET status = $2,
              published_at = CASE WHEN $3 THEN COALESCE(published_at, now()) ELSE published_at END,
              updated_at = now()
        WHERE id = $1 AND status = ANY($4::text[]) AND deleted_at IS NULL
        RETURNING id`,
      [id, to, publish, from],
    );
    return rows.length > 0;
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, creatorIds: readonly string[] | null) {
    const rows = await sql.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM peo_job_postings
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
    return { total, byStatus, open: byStatus.open ?? 0 };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string): Promise<JobRow[]> {
    const w = this.where({ creatorIds: null });
    w.params[0] = workspaceId;
    return sql.query<JobRow>(`${SELECT} WHERE ${w.sql} ORDER BY j.title`, w.params);
  }
}

export type CreateJobInput = {
  title: string;
  departmentId: string | null;
  locationText: string | null;
  employmentType: string;
  description: string;
  requirements: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: string;
  openings: number;
};
