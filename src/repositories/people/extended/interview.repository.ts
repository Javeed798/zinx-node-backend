import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type InterviewRow = {
  id: string;
  candidateId: string;
  candidateName: string;
  jobId: string | null;
  jobTitle: string | null;
  scheduledAt: Date;
  durationMinutes: number;
  mode: string;
  locationOrLink: string | null;
  interviewerIds: string[];
  status: string;
  rating: number | null;
  feedback: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

const SELECT = `
  SELECT i.id,
         i.candidate_id AS "candidateId",
         c.full_name AS "candidateName",
         i.job_id AS "jobId",
         j.title AS "jobTitle",
         i.scheduled_at AS "scheduledAt",
         i.duration_minutes AS "durationMinutes",
         i.mode,
         i.location_or_link AS "locationOrLink",
         i.interviewer_ids AS "interviewerIds",
         i.status,
         i.rating,
         i.feedback,
         i.created_by AS "createdBy",
         i.created_at AS "createdAt",
         i.updated_at AS "updatedAt"
    FROM peo_interviews i
    JOIN peo_candidates c ON c.id = i.candidate_id
    LEFT JOIN peo_job_postings j ON j.id = i.job_id`;

export class InterviewRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { creatorIds: readonly string[] | null; status?: string; jobId?: string; candidateId?: string },
    page: PageQuery,
  ) {
    const params: unknown[] = [workspaceId, filter.creatorIds, filter.status ?? null, filter.jobId ?? null, filter.candidateId ?? null];
    const where = `
      i.workspace_id = $1 AND i.deleted_at IS NULL
      AND ($2::uuid[] IS NULL OR i.created_by = ANY($2::uuid[]))
      AND ($3::text IS NULL OR i.status = $3)
      AND ($4::uuid IS NULL OR i.job_id = $4)
      AND ($5::uuid IS NULL OR i.candidate_id = $5)`;
    const items = await sql.query<InterviewRow>(
      `${SELECT} WHERE ${where} ORDER BY i.scheduled_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(`SELECT count(*)::int AS total FROM peo_interviews i WHERE ${where}`, params);
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<InterviewRow | null> {
    const rows = await sql.query<InterviewRow>(`${SELECT} WHERE i.workspace_id = $1 AND i.id = $2 AND i.deleted_at IS NULL`, [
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
      scheduledAt: string;
      durationMinutes: number;
      mode: string;
      locationOrLink: string | null;
      interviewerIds: string[];
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_interviews (
         id, workspace_id, candidate_id, job_id, scheduled_at, duration_minutes, mode,
         location_or_link, interviewer_ids, status, created_by
       ) VALUES ($1,$2,$3,$4,$5::timestamptz,$6,$7,$8,$9,'scheduled',$10)`,
      [
        id,
        workspaceId,
        body.candidateId,
        body.jobId,
        body.scheduledAt,
        body.durationMinutes,
        body.mode,
        body.locationOrLink,
        body.interviewerIds,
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
      scheduledAt: string;
      durationMinutes: number;
      mode: string;
      locationOrLink: string | null;
      interviewerIds: string[];
      status: string;
      rating: number | null;
      feedback: string | null;
    }>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    let i = 3;
    const map: [string, string, boolean][] = [
      ['jobId', 'job_id', false],
      ['scheduledAt', 'scheduled_at', true],
      ['durationMinutes', 'duration_minutes', false],
      ['mode', 'mode', false],
      ['locationOrLink', 'location_or_link', false],
      ['interviewerIds', 'interviewer_ids', false],
      ['status', 'status', false],
      ['rating', 'rating', false],
      ['feedback', 'feedback', false],
    ];
    for (const [key, col, ts] of map) {
      if (patch[key as keyof typeof patch] !== undefined) {
        fields.push(`${col} = $${i++}${ts ? '::timestamptz' : ''}`);
        params.push(patch[key as keyof typeof patch]);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(`UPDATE peo_interviews SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, params);
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string, creatorIds: readonly string[] | null) {
    const rows = await sql.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM peo_interviews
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
    return { total, byStatus, upcoming: byStatus.scheduled ?? 0 };
  }

  async exportRows(sql: SqlExecutor, workspaceId: string): Promise<InterviewRow[]> {
    return sql.query<InterviewRow>(
      `${SELECT} WHERE i.workspace_id = $1 AND i.deleted_at IS NULL ORDER BY i.scheduled_at DESC`,
      [workspaceId],
    );
  }
}
