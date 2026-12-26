import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { optionalPage, pageMeta } from '../http/page.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { audit, json, RECRUIT_SLUGS, slugify, uniqueStrings } from './common.js';
import { copyStagesToJob } from './defaults.js';
import { canonicalSkill } from './intel/skills.js';
import type { BlindReview } from './programs/blind-review.js';
import { assertPublishable, assertRequisitionLinkable } from './programs/requisitions.service.js';
import type { RecruitAccess, RecruitScope } from './recruit-access.js';
import type { jobBodySchema, jobListQuery, jobPatchSchema, stageBody } from './schemas.js';

export const JOB_SELECT = `
  SELECT j.id, j.workspace_id AS "workspaceId", j.organization_id AS "organizationId", j.code, j.title, j.slug,
         j.department_id AS "departmentId", d.name AS "departmentName",
         j.designation_id AS "designationId", g.name AS "designationName",
         j.summary, j.description, j.responsibilities,
         j.required_qualifications AS "requiredQualifications", j.preferred_qualifications AS "preferredQualifications",
         j.required_skills AS "requiredSkills", j.preferred_skills AS "preferredSkills",
         j.experience_min::float AS "experienceMin", j.experience_max::float AS "experienceMax",
         j.experience_level AS "experienceLevel", j.education_level AS "educationLevel",
         j.salary_min::float AS "salaryMin", j.salary_max::float AS "salaryMax", j.currency,
         j.salary_period AS "salaryPeriod", j.salary_visible AS "salaryVisible",
         j.employment_type AS "employmentType", j.work_arrangement AS "workArrangement",
         j.locations, j.country, j.category, j.industry, j.tags, j.vacancies, j.visibility, j.status,
         j.publish_at AS "publishAt", j.published_at AS "publishedAt", j.closes_at AS "closesAt",
         j.is_featured AS "isFeatured", j.questions, j.interview_plan AS "interviewPlan", j.scorecard, j.settings,
         j.views_count AS "viewsCount", j.hiring_manager_id AS "hiringManagerId",
         j.requisition_id AS "requisitionId", j.blind_review AS "blindReview",
         trim(concat_ws(' ', hm.first_name, hm.last_name)) AS "hiringManagerName",
         j.created_by AS "createdBy", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName",
         j.created_at AS "createdAt", j.updated_at AS "updatedAt", j.archived_at AS "archivedAt"
    FROM ats_jobs j
    LEFT JOIN cfg_options d ON d.id = j.department_id
    LEFT JOIN cfg_options g ON g.id = j.designation_id
    LEFT JOIN core_users hm ON hm.id = j.hiring_manager_id
    LEFT JOIN core_users cu ON cu.id = j.created_by`;

export type JobRecord = {
  id: string;
  workspaceId: string;
  organizationId: string;
  title: string;
  slug: string;
  status: string;
  requiredSkills: string[];
  preferredSkills: string[];
  experienceMin: number | null;
  experienceMax: number | null;
  educationLevel: string | null;
  locations: string[];
  workArrangement: string;
  salaryMax: number | null;
  currency: string;
  description: string;
  questions: { id: string; label: string; type: string; required: boolean; knockout?: Record<string, unknown> | null }[];
  interviewPlan: { id: string; name: string; type: string; durationMinutes: number; interviewerIds: string[]; codingEnabled: boolean; criteria: unknown[] }[];
  scorecard: { id: string; label: string; weight: number }[];
  createdBy: string;
  hiringManagerId: string | null;
  [key: string]: unknown;
};

type JobBody = z.infer<typeof jobBodySchema>;
type JobPatch = z.infer<typeof jobPatchSchema>;

const COLUMN_MAP: [keyof JobBody, string, 'json' | 'plain'][] = [
  ['title', 'title', 'plain'],
  ['code', 'code', 'plain'],
  ['departmentId', 'department_id', 'plain'],
  ['designationId', 'designation_id', 'plain'],
  ['summary', 'summary', 'plain'],
  ['description', 'description', 'plain'],
  ['responsibilities', 'responsibilities', 'plain'],
  ['requiredQualifications', 'required_qualifications', 'plain'],
  ['preferredQualifications', 'preferred_qualifications', 'plain'],
  ['requiredSkills', 'required_skills', 'plain'],
  ['preferredSkills', 'preferred_skills', 'plain'],
  ['experienceMin', 'experience_min', 'plain'],
  ['experienceMax', 'experience_max', 'plain'],
  ['experienceLevel', 'experience_level', 'plain'],
  ['educationLevel', 'education_level', 'plain'],
  ['salaryMin', 'salary_min', 'plain'],
  ['salaryMax', 'salary_max', 'plain'],
  ['currency', 'currency', 'plain'],
  ['salaryPeriod', 'salary_period', 'plain'],
  ['salaryVisible', 'salary_visible', 'plain'],
  ['employmentType', 'employment_type', 'plain'],
  ['workArrangement', 'work_arrangement', 'plain'],
  ['locations', 'locations', 'plain'],
  ['country', 'country', 'plain'],
  ['category', 'category', 'plain'],
  ['industry', 'industry', 'plain'],
  ['tags', 'tags', 'plain'],
  ['vacancies', 'vacancies', 'plain'],
  ['visibility', 'visibility', 'plain'],
  ['closesAt', 'closes_at', 'plain'],
  ['isFeatured', 'is_featured', 'plain'],
  ['questions', 'questions', 'json'],
  ['interviewPlan', 'interview_plan', 'json'],
  ['scorecard', 'scorecard', 'json'],
  ['hiringManagerId', 'hiring_manager_id', 'plain'],
  ['requisitionId', 'requisition_id', 'plain'],
  ['blindReview', 'blind_review', 'plain'],
];

function normalize(body: JobPatch): JobPatch {
  const out: JobPatch = { ...body };
  if (body.requiredSkills) out.requiredSkills = uniqueStrings(body.requiredSkills.map(canonicalSkill));
  if (body.preferredSkills) out.preferredSkills = uniqueStrings(body.preferredSkills.map(canonicalSkill));
  if (body.tags) out.tags = uniqueStrings(body.tags);
  if (body.locations) out.locations = uniqueStrings(body.locations);
  if (
    body.experienceMin !== undefined &&
    body.experienceMax !== undefined &&
    body.experienceMin !== null &&
    body.experienceMax !== null &&
    body.experienceMin > body.experienceMax
  ) {
    throw new ValidationError({ experienceMax: 'Maximum experience must be at least the minimum' });
  }
  if (body.salaryMin != null && body.salaryMax != null && body.salaryMin > body.salaryMax) {
    throw new ValidationError({ salaryMax: 'Maximum salary must be at least the minimum' });
  }
  return out;
}

export class JobsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly blind: BlindReview | null = null,
  ) {}

  async find(tx: SqlExecutor, workspaceId: string, id: string): Promise<JobRecord | null> {
    const rows = await tx.query<JobRecord>(`${JOB_SELECT} WHERE j.workspace_id = $1 AND j.id = $2 AND j.deleted_at IS NULL`, [workspaceId, id]);
    return rows[0] ?? null;
  }

  private async requireVisible(tx: SqlExecutor, scope: RecruitScope, id: string): Promise<JobRecord> {
    const job = await this.find(tx, scope.workspaceId, id);
    if (job === null) throw new NotFoundError('Job', id);
    const visible = await this.access.visibleJobIds(tx, scope);
    if (visible !== null && !visible.includes(id)) throw new NotFoundError('Job', id);
    return job;
  }

  private requireManage(scope: RecruitScope): void {
    this.access.require(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE, 'Only recruiters can manage job postings');
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof jobListQuery>) {
    const paging = optionalPage(query);
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      const visible = await this.access.visibleJobIds(tx, scope);
      const params: unknown[] = [workspaceId];
      const where = ['j.workspace_id = $1', 'j.deleted_at IS NULL'];
      if (visible !== null) {
        params.push(visible);
        where.push(`j.id = ANY($${params.length}::uuid[])`);
      }
      if (query.status && query.status !== 'all') {
        params.push(query.status);
        where.push(`j.status = $${params.length}`);
      } else if (!query.status) {
        where.push(`j.status <> 'archived'`);
      }
      if (query.departmentId) {
        params.push(query.departmentId);
        where.push(`j.department_id = $${params.length}`);
      }
      if (query.mine === 'true') {
        params.push(scope.userId);
        where.push(`(j.created_by = $${params.length} OR j.hiring_manager_id = $${params.length} OR EXISTS (SELECT 1 FROM ats_job_team t WHERE t.job_id = j.id AND t.user_id = $${params.length}))`);
      }
      if (query.q) {
        params.push(`%${query.q}%`);
        where.push(`(j.title ILIKE $${params.length} OR j.code ILIKE $${params.length} OR array_to_string(j.required_skills, ' ') ILIKE $${params.length})`);
      }
      const rows = await tx.query(
        `${JOB_SELECT.replace('SELECT j.id,', `SELECT
            (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id) AS "applicantCount",
            (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id AND a.status = 'active') AS "activeCount",
            (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id AND a.applied_at > now() - interval '7 days') AS "newCount",
            (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id AND a.status = 'hired') AS "hiredCount",
            (SELECT count(*)::int FROM ats_interviews i WHERE i.job_id = j.id AND i.status = 'scheduled' AND i.starts_at > now()) AS "upcomingInterviews",
            j.id,`)}
          WHERE ${where.join(' AND ')}
          ORDER BY CASE j.status WHEN 'published' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'draft' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END, j.updated_at DESC, j.id DESC
          LIMIT ${paging?.limit ?? 500} OFFSET ${paging?.offset ?? 0}`,
        params,
      );
      const total = paging ? ((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_jobs j WHERE ${where.join(' AND ')}`, params))[0]?.n ?? 0) : rows.length;
      const counts = await tx.query<{ status: string; count: number }>(
        `SELECT status, count(*)::int AS count FROM ats_jobs WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`,
        [workspaceId],
      );
      return {
        items: rows,
        ...pageMeta(paging, total),
        counts: Object.fromEntries(counts.map((c) => [c.status, c.count])),
        canManage: this.access.can(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE),
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      const job = await this.requireVisible(tx, scope, id);
      const [team, stages] = await Promise.all([this.team(tx, id), this.stages(tx, workspaceId, id)]);
      const roles = await this.access.jobRoles(tx, id, scope.userId);
      return {
        ...job,
        team,
        stages,
        myRoles: roles,
        canManage: this.access.can(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE),
        canMovePipeline:
          this.access.isRecruiter(scope) ||
          (this.access.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE) && roles.some((r) => ['recruiter', 'hiring_manager', 'owner', 'coordinator'].includes(r))),
      };
    });
  }

  async team(tx: SqlExecutor, jobId: string) {
    return tx.query<{ userId: string; role: string; name: string; email: string }>(
      `SELECT t.user_id AS "userId", t.role, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.email
         FROM ats_job_team t JOIN core_users u ON u.id = t.user_id
        WHERE t.job_id = $1 ORDER BY t.role, name`,
      [jobId],
    );
  }

  async stages(tx: SqlExecutor, workspaceId: string, jobId: string) {
    return tx.query<{ id: string; key: string; name: string; category: string; position: number; color: string | null; slaDays: number | null; count: number; autoTemplate: string | null }>(
      `SELECT s.id, s.key, s.name, s.category, s.position, s.color, s.sla_days AS "slaDays", s.auto_template AS "autoTemplate",
              (SELECT count(*)::int FROM ats_applications a WHERE a.stage_id = s.id) AS count
         FROM ats_pipeline_stages s
        WHERE s.workspace_id = $1 AND s.job_id = $2 AND s.deleted_at IS NULL
        ORDER BY s.position`,
      [workspaceId, jobId],
    );
  }

  private async uniqueSlug(tx: SqlExecutor, workspaceId: string, title: string, exceptId?: string): Promise<string> {
    const base = slugify(title, 70);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const rows = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_jobs WHERE workspace_id = $1 AND lower(slug) = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, candidate, exceptId ?? null],
      );
      if ((rows[0]?.n ?? 0) === 0) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 6)}`;
  }

  private async writeTeam(tx: SqlExecutor, workspaceId: string, jobId: string, team: { userId: string; role: string }[]) {
    const valid = await tx.query<{ id: string }>(
      `SELECT u.id FROM core_users u JOIN core_members m ON m.user_id = u.id AND m.workspace_id = $1 AND m.deleted_at IS NULL
        WHERE u.id = ANY($2::uuid[]) AND u.deleted_at IS NULL`,
      [workspaceId, team.map((t) => t.userId)],
    );
    const allowed = new Set(valid.map((v) => v.id));
    await tx.query(`DELETE FROM ats_job_team WHERE job_id = $1`, [jobId]);
    for (const member of team) {
      if (!allowed.has(member.userId)) continue;
      await tx.query(
        `INSERT INTO ats_job_team (job_id, user_id, workspace_id, role) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [jobId, member.userId, workspaceId, member.role],
      );
    }
  }

  async create(actor: Actor, workspaceId: string, raw: JobBody) {
    const body = normalize(raw) as JobBody;
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireManage(scope);
      if (body.requisitionId) await assertRequisitionLinkable(tx, workspaceId, body.requisitionId);
      const id = randomUUID();
      const slug = await this.uniqueSlug(tx, workspaceId, body.title);
      const cols = ['id', 'workspace_id', 'organization_id', 'slug', 'created_by', 'status'];
      const values: unknown[] = [id, workspaceId, scope.organizationId, slug, actor.userId, 'draft'];
      const casts: string[] = ['', '', '', '', '', ''];
      for (const [key, column, kind] of COLUMN_MAP) {
        const value = body[key];
        if (value === undefined) continue;
        cols.push(column);
        values.push(kind === 'json' ? json(value) : value);
        casts.push(kind === 'json' ? '::jsonb' : '');
      }
      await tx.query(
        `INSERT INTO ats_jobs (${cols.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}${casts[i]}`).join(', ')})`,
        values,
      );
      await copyStagesToJob(tx, workspaceId, id);
      const team = body.team ?? [];
      if (!team.some((t) => t.userId === actor.userId)) team.push({ userId: actor.userId, role: 'recruiter' });
      if (body.hiringManagerId && !team.some((t) => t.userId === body.hiringManagerId && t.role === 'hiring_manager')) {
        team.push({ userId: body.hiringManagerId, role: 'hiring_manager' });
      }
      await this.writeTeam(tx, workspaceId, id, team);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'job', entityId: id, action: 'created' });
      return this.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, raw: JobPatch) {
    const body = normalize(raw);
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireManage(scope);
      const job = await this.requireVisible(tx, scope, id);
      if (job.status === 'archived') throw new ConflictError('JOB_ARCHIVED', 'Archived jobs cannot be edited. Restore it first.');
      if (body.requisitionId && body.requisitionId !== job.requisitionId) await assertRequisitionLinkable(tx, workspaceId, body.requisitionId);
      if (body.requisitionId === null && job.requisitionId && ['published', 'scheduled'].includes(job.status)) await assertPublishable(tx, workspaceId, null);
      const sets: string[] = [];
      const params: unknown[] = [workspaceId, id];
      for (const [key, column, kind] of COLUMN_MAP) {
        const value = body[key];
        if (value === undefined) continue;
        params.push(kind === 'json' ? json(value) : value);
        sets.push(`${column} = $${params.length}${kind === 'json' ? '::jsonb' : ''}`);
      }
      if (body.title && body.title !== job.title && job.status === 'draft') {
        params.push(await this.uniqueSlug(tx, workspaceId, body.title, id));
        sets.push(`slug = $${params.length}`);
      }
      if (sets.length > 0) {
        await tx.query(`UPDATE ats_jobs SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1 AND id = $2`, params);
      }
      if (body.team) await this.writeTeam(tx, workspaceId, id, body.team);
      return this.find(tx, workspaceId, id);
    });
  }

  private async transition(actor: Actor, workspaceId: string, id: string, action: string, apply: (tx: SqlExecutor, job: JobRecord) => Promise<void>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireManage(scope);
      const job = await this.requireVisible(tx, scope, id);
      await apply(tx, job);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'job', entityId: id, action });
      return this.find(tx, workspaceId, id);
    });
  }

  async publish(actor: Actor, workspaceId: string, id: string, publishAt: string | null | undefined) {
    return this.transition(actor, workspaceId, id, publishAt ? 'scheduled' : 'published', async (tx, job) => {
      if (['archived'].includes(job.status)) throw new ConflictError('JOB_ARCHIVED', 'Restore the job before publishing');
      if (!job.description || job.description.trim().length < 20) {
        throw new ValidationError({ description: 'Add a job description (at least 20 characters) before publishing' });
      }
      await assertPublishable(tx, workspaceId, (job.requisitionId as string | null) ?? null);
      if (publishAt && new Date(publishAt).getTime() > Date.now() + 30_000) {
        await tx.query(`UPDATE ats_jobs SET status = 'scheduled', publish_at = $2, updated_at = now() WHERE id = $1`, [id, publishAt]);
      } else {
        await tx.query(
          `UPDATE ats_jobs SET status = 'published', publish_at = NULL, published_at = COALESCE(published_at, now()), updated_at = now() WHERE id = $1`,
          [id],
        );
      }
    });
  }

  async unpublish(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, 'unpublished', async (tx, job) => {
      if (!['published', 'scheduled'].includes(job.status)) throw new ConflictError('INVALID_STATUS', 'Only live or scheduled jobs can be unpublished');
      await tx.query(`UPDATE ats_jobs SET status = 'paused', publish_at = NULL, updated_at = now() WHERE id = $1`, [id]);
    });
  }

  async close(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, 'closed', async (tx) => {
      await tx.query(`UPDATE ats_jobs SET status = 'closed', updated_at = now() WHERE id = $1`, [id]);
    });
  }

  async archive(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, 'archived', async (tx) => {
      await tx.query(`UPDATE ats_jobs SET status = 'archived', archived_at = now(), updated_at = now() WHERE id = $1`, [id]);
    });
  }

  async restore(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, 'restored', async (tx) => {
      await tx.query(`UPDATE ats_jobs SET status = 'draft', archived_at = NULL, updated_at = now() WHERE id = $1`, [id]);
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, 'deleted', async (tx, job) => {
      const apps = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_applications WHERE job_id = $1`, [id]);
      if ((apps[0]?.n ?? 0) > 0 || job.status !== 'draft') {
        throw new ConflictError('JOB_IN_USE', 'Only draft jobs without applicants can be deleted. Archive it instead.');
      }
      await tx.query(`UPDATE ats_jobs SET deleted_at = now() WHERE id = $1`, [id]);
    });
  }

  async duplicate(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireManage(scope);
      const job = await this.requireVisible(tx, scope, id);
      const newId = randomUUID();
      const slug = await this.uniqueSlug(tx, workspaceId, `${job.title} copy`);
      await tx.query(
        `INSERT INTO ats_jobs (id, workspace_id, organization_id, code, title, slug, department_id, designation_id, summary, description,
            responsibilities, required_qualifications, preferred_qualifications, required_skills, preferred_skills, experience_min,
            experience_max, experience_level, education_level, salary_min, salary_max, currency, salary_period, salary_visible,
            employment_type, work_arrangement, locations, country, category, industry, tags, vacancies, visibility, status,
            questions, interview_plan, scorecard, settings, hiring_manager_id, created_by)
         SELECT $3, workspace_id, organization_id, NULL, title || ' (copy)', $4, department_id, designation_id, summary, description,
            responsibilities, required_qualifications, preferred_qualifications, required_skills, preferred_skills, experience_min,
            experience_max, experience_level, education_level, salary_min, salary_max, currency, salary_period, salary_visible,
            employment_type, work_arrangement, locations, country, category, industry, tags, vacancies, visibility, 'draft',
            questions, interview_plan, scorecard, settings, hiring_manager_id, $5
           FROM ats_jobs WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id, newId, slug, actor.userId],
      );
      await copyStagesToJob(tx, workspaceId, newId, id);
      await tx.query(
        `INSERT INTO ats_job_team (job_id, user_id, workspace_id, role) SELECT $2, user_id, workspace_id, role FROM ats_job_team WHERE job_id = $1`,
        [id, newId],
      );
      return this.find(tx, workspaceId, newId);
    });
  }

  async setTeam(actor: Actor, workspaceId: string, id: string, team: { userId: string; role: string }[]) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireManage(scope);
      await this.requireVisible(tx, scope, id);
      await this.writeTeam(tx, workspaceId, id, team);
      const hm = team.find((t) => t.role === 'hiring_manager');
      if (hm) await tx.query(`UPDATE ats_jobs SET hiring_manager_id = $2, updated_at = now() WHERE id = $1`, [id, hm.userId]);
      return this.team(tx, id);
    });
  }

  // --- Stages ---------------------------------------------------------------

  async addStage(actor: Actor, workspaceId: string, jobId: string | null, body: z.infer<typeof stageBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, jobId ? RECRUIT_SLUGS.jobs : RECRUIT_SLUGS.settings);
      this.access.require(scope, jobId ? RECRUIT_SLUGS.jobs : RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      if (jobId) await this.requireVisible(tx, scope, jobId);
      const terminal = await tx.query<{ position: number }>(
        `SELECT min(position) AS position FROM ats_pipeline_stages
          WHERE workspace_id = $1 AND job_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL AND category IN ('hired','rejected','withdrawn')`,
        [workspaceId, jobId],
      );
      const insertAt =
        terminal[0]?.position ??
        ((await tx.query<{ n: number }>(
          `SELECT COALESCE(max(position) + 1, 0)::int AS n FROM ats_pipeline_stages WHERE workspace_id = $1 AND job_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL`,
          [workspaceId, jobId],
        ))[0]?.n ?? 0);
      await tx.query(
        `UPDATE ats_pipeline_stages SET position = position + 1 WHERE workspace_id = $1 AND job_id IS NOT DISTINCT FROM $2 AND position >= $3 AND deleted_at IS NULL`,
        [workspaceId, jobId, insertAt],
      );
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_pipeline_stages (id, workspace_id, job_id, key, name, category, position, color, sla_days, auto_template)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, jobId, `${slugify(body.name, 30)}-${id.slice(0, 4)}`, body.name, body.category, insertAt, body.color ?? null, body.slaDays ?? null, body.autoTemplate ?? null],
      );
      return { id };
    });
  }

  async updateStage(actor: Actor, workspaceId: string, stageId: string, body: Partial<z.infer<typeof stageBody>>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      const stage = await this.stageRow(tx, workspaceId, stageId);
      this.access.require(scope, stage.jobId ? RECRUIT_SLUGS.jobs : RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      await tx.query(
        `UPDATE ats_pipeline_stages SET name = COALESCE($2, name), color = COALESCE($3, color),
                sla_days = CASE WHEN $4::boolean THEN $5 ELSE sla_days END,
                auto_template = CASE WHEN $6::boolean THEN $7 ELSE auto_template END,
                category = CASE WHEN is_system THEN category ELSE COALESCE($8, category) END,
                updated_at = now()
          WHERE id = $1`,
        [stageId, body.name ?? null, body.color ?? null, body.slaDays !== undefined, body.slaDays ?? null, body.autoTemplate !== undefined, body.autoTemplate ?? null, body.category ?? null],
      );
      return { id: stageId };
    });
  }

  private async stageRow(tx: SqlExecutor, workspaceId: string, stageId: string) {
    const rows = await tx.query<{ id: string; jobId: string | null; category: string; isSystem: boolean }>(
      `SELECT id, job_id AS "jobId", category, is_system AS "isSystem" FROM ats_pipeline_stages WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [stageId, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Stage', stageId);
    return rows[0];
  }

  async deleteStage(actor: Actor, workspaceId: string, stageId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      const stage = await this.stageRow(tx, workspaceId, stageId);
      this.access.require(scope, stage.jobId ? RECRUIT_SLUGS.jobs : RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      if (['applied', 'hired', 'rejected', 'withdrawn'].includes(stage.category)) {
        throw new ConflictError('STAGE_REQUIRED', 'Applied, Hired, Rejected and Withdrawn stages are required by the pipeline');
      }
      const used = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_applications WHERE stage_id = $1`, [stageId]);
      if ((used[0]?.n ?? 0) > 0) throw new ConflictError('STAGE_IN_USE', 'Move candidates out of this stage before deleting it');
      await tx.query(`UPDATE ats_pipeline_stages SET deleted_at = now() WHERE id = $1`, [stageId]);
      return { ok: true };
    });
  }

  async reorderStages(actor: Actor, workspaceId: string, jobId: string | null, stageIds: string[]) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.access.require(scope, jobId ? RECRUIT_SLUGS.jobs : RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      for (const [position, id] of stageIds.entries()) {
        await tx.query(
          `UPDATE ats_pipeline_stages SET position = $4, updated_at = now() WHERE id = $1 AND workspace_id = $2 AND job_id IS NOT DISTINCT FROM $3`,
          [id, workspaceId, jobId, position],
        );
      }
      return { ok: true };
    });
  }

  async workspaceStages(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.pipeline);
      return tx.query(
        `SELECT id, key, name, category, position, color, sla_days AS "slaDays", is_system AS "isSystem", auto_template AS "autoTemplate"
           FROM ats_pipeline_stages WHERE workspace_id = $1 AND job_id IS NULL AND deleted_at IS NULL ORDER BY position`,
        [workspaceId],
      );
    });
  }

  // --- Pipeline -------------------------------------------------------------

  async pipeline(actor: Actor, workspaceId: string, jobId: string, filter: { q?: string; minScore?: number; includeClosed?: boolean }) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.pipeline);
      const job = await this.find(tx, workspaceId, jobId);
      if (job === null) throw new NotFoundError('Job', jobId);
      const visible = await this.access.visibleJobIds(tx, scope);
      if (visible !== null && !visible.includes(jobId)) throw new NotFoundError('Job', jobId);
      const stages = await this.stages(tx, workspaceId, jobId);
      const params: unknown[] = [jobId];
      const where = ['a.job_id = $1'];
      if (!filter.includeClosed) where.push(`(a.status = 'active' OR a.status = 'hired' OR a.stage_changed_at > now() - interval '30 days')`);
      if (filter.q) {
        params.push(`%${filter.q}%`);
        where.push(`(c.first_name || ' ' || c.last_name ILIKE $${params.length} OR c.email ILIKE $${params.length} OR array_to_string(c.skills, ' ') ILIKE $${params.length})`);
      }
      if (filter.minScore !== undefined) {
        params.push(filter.minScore);
        where.push(`COALESCE(a.match_score, 0) >= $${params.length}`);
      }
      const cards = await tx.query<{ id: string; candidateId: string }>(
        `SELECT a.id, a.stage_id AS "stageId", a.status, a.match_score::float AS "matchScore", a.rating, a.source,
                a.applied_at AS "appliedAt", a.stage_changed_at AS "stageChangedAt", a.knockout_failed AS "knockoutFailed", a.withdrawn_by AS "withdrawnBy",
                a.recruiter_id AS "recruiterId", trim(concat_ws(' ', ru.first_name, ru.last_name)) AS "recruiterName",
                c.id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.email,
                c.photo_url AS "photoUrl", c.headline, c.current_company AS "currentCompany", c.location,
                c.total_experience_years::float AS "experienceYears", c.skills, c.tags,
                (SELECT count(*)::int FROM ats_interviews i WHERE i.application_id = a.id AND i.status IN ('scheduled','in_progress')) AS "upcomingInterviews",
                (SELECT count(*)::int FROM ats_feedback f WHERE f.application_id = a.id AND f.status = 'submitted') AS "feedbackCount",
                (SELECT count(*)::int FROM ats_notes n WHERE n.application_id = a.id AND n.deleted_at IS NULL) AS "noteCount"
           FROM ats_applications a
           JOIN ats_candidates c ON c.id = a.candidate_id
           LEFT JOIN core_users ru ON ru.id = a.recruiter_id
          WHERE ${where.join(' AND ')}
          ORDER BY a.stage_changed_at DESC
          LIMIT 2000`,
        params,
      );
      if (this.blind) {
        const blinded = await this.blind.blinded(tx, scope, cards.map((c) => c.id));
        this.blind.redactRows(cards, blinded, (c) => c.id, (c) => c.candidateId, false);
      }
      const roles = await this.access.jobRoles(tx, jobId, scope.userId);
      return {
        job: { id: job.id, title: job.title, status: job.status, requiredSkills: job.requiredSkills },
        stages,
        cards,
        canMove:
          this.access.isRecruiter(scope) ||
          (this.access.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE) && roles.some((r) => ['recruiter', 'hiring_manager', 'owner', 'coordinator'].includes(r))),
      };
    });
  }

  /** Publishes scheduled jobs whose time has come and closes jobs past their deadline. */
  async tick(): Promise<{ published: number; closed: number }> {
    return this.sql.run(async (tx) => {
      const published = await tx.query(
        `UPDATE ats_jobs SET status = 'published', published_at = COALESCE(published_at, now()), publish_at = NULL, updated_at = now()
          WHERE status = 'scheduled' AND publish_at <= now() AND deleted_at IS NULL RETURNING id`,
      );
      const closed = await tx.query(
        `UPDATE ats_jobs SET status = 'closed', updated_at = now()
          WHERE status = 'published' AND closes_at IS NOT NULL AND closes_at < now() AND deleted_at IS NULL RETURNING id`,
      );
      return { published: published.length, closed: closed.length };
    });
  }
}
