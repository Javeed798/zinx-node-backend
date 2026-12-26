import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { escapeHtml, json, RECRUIT_SLUGS, userName } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { JobsService } from '../jobs.service.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import { jobBodySchema } from '../schemas.js';
import {
  type jobFromTemplateBody,
  type saveAsTemplateBody,
  type taskBody,
  type taskListQuery,
  type taskPatchBody,
  TEMPLATE_FIELDS,
  type templateBody,
  type templatePatchBody,
  templatePayloadSchema,
} from './ops.schemas.js';

const TASK_SELECT = `
  SELECT t.id, t.title, t.notes, t.due_at AS "dueAt", t.priority, t.status, t.source, t.rule_id AS "ruleId",
         t.application_id AS "applicationId", t.candidate_id AS "candidateId",
         trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle",
         t.assignee_id AS "assigneeId", trim(concat_ws(' ', au.first_name, au.last_name)) AS "assigneeName",
         t.created_by AS "createdBy", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName",
         t.completed_at AS "completedAt", t.created_at AS "createdAt", t.updated_at AS "updatedAt",
         (t.status = 'open' AND t.due_at IS NOT NULL AND t.due_at < now()) AS overdue
    FROM ats_recruit_tasks t
    LEFT JOIN ats_applications a ON a.id = t.application_id
    LEFT JOIN ats_candidates c ON c.id = COALESCE(t.candidate_id, a.candidate_id)
    LEFT JOIN ats_jobs j ON j.id = a.job_id
    LEFT JOIN core_users au ON au.id = t.assignee_id
    LEFT JOIN core_users cu ON cu.id = t.created_by`;

const TEMPLATE_SELECT = `
  SELECT t.id, t.name, t.description, t.payload, t.use_count AS "useCount", t.created_at AS "createdAt", t.updated_at AS "updatedAt",
         trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
    FROM ats_job_templates t LEFT JOIN core_users u ON u.id = t.created_by`;

type FeedJob = {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  description: string;
  employmentType: string;
  workArrangement: string;
  locations: string[];
  country: string | null;
  category: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: string;
  salaryPeriod: string;
  salaryVisible: boolean;
  publishedAt: string | null;
  closesAt: string | null;
  departmentName: string | null;
};

const xml = (value: unknown) => `<![CDATA[${String(value ?? '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;

/** The recruiter's desk: follow-up tasks, reusable job templates and the public job feed for aggregators. */
export class RecruiterDeskService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
    private readonly jobs: JobsService,
    private readonly comms: RecruitComms,
  ) {}

  // --- Tasks --------------------------------------------------------------------------------------

  private canSeeTeam(scope: RecruitScope): boolean {
    return this.access.isRecruiter(scope) || this.access.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE);
  }

  async listTasks(actor: Actor, workspaceId: string, query: z.infer<typeof taskListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      if (query.applicationId) await this.access.requireApplication(tx, scope, query.applicationId);
      const team = query.scope === 'team' && this.canSeeTeam(scope);
      const pageSize = query.pageSize ?? 25;
      const offset = ((query.page ?? 1) - 1) * pageSize;
      const conditions = ['t.workspace_id = $1'];
      const params: unknown[] = [workspaceId];
      // An application's tasks are shared by everyone who can see the application.
      if (!team && !query.applicationId) {
        params.push(scope.userId);
        conditions.push(`t.assignee_id = $${params.length}`);
      }
      if (query.applicationId) {
        params.push(query.applicationId);
        conditions.push(`t.application_id = $${params.length}`);
      }
      if (query.status === 'overdue') conditions.push(`t.status = 'open' AND t.due_at < now()`);
      else if (query.status) {
        params.push(query.status);
        conditions.push(`t.status = $${params.length}`);
      }
      const where = conditions.join(' AND ');
      const items = await tx.query(
        `${TASK_SELECT} WHERE ${where}
          ORDER BY (t.status = 'open') DESC, t.due_at NULLS LAST, CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, t.created_at DESC
          LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      );
      const [counts] = await tx.query<{ open: number; overdue: number; dueToday: number; doneThisWeek: number }>(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open,
                count(*) FILTER (WHERE status = 'open' AND due_at < now())::int AS overdue,
                count(*) FILTER (WHERE status = 'open' AND due_at >= date_trunc('day', now()) AND due_at < date_trunc('day', now()) + interval '1 day')::int AS "dueToday",
                count(*) FILTER (WHERE status = 'done' AND completed_at > now() - interval '7 days')::int AS "doneThisWeek"
           FROM ats_recruit_tasks t WHERE t.workspace_id = $1 AND ($2::boolean OR t.assignee_id = $3)`,
        [workspaceId, team, scope.userId],
      );
      const [total] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_recruit_tasks t WHERE ${where}`, params);
      return { items, total: total?.n ?? 0, page: query.page ?? 1, pageSize, counts, scope: team ? 'team' : 'mine' };
    });
  }

  private async requireMember(tx: SqlExecutor, workspaceId: string, userId: string): Promise<void> {
    const [m] = await tx.query(`SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, userId]);
    if (!m) throw new ValidationError({ assigneeId: 'The assignee is not a member of this workspace' });
  }

  private async task(tx: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await tx.query<{ id: string; assigneeId: string; createdBy: string | null; applicationId: string | null; title: string }>(`${TASK_SELECT} WHERE t.id = $1 AND t.workspace_id = $2`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Task', id);
    return row;
  }

  async createTask(actor: Actor, workspaceId: string, body: z.infer<typeof taskBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE, 'You cannot create recruiting tasks');
      let candidateId = body.candidateId ?? null;
      if (body.applicationId) candidateId = (await this.access.requireApplication(tx, scope, body.applicationId)).candidateId;
      const assignee = body.assigneeId ?? scope.userId;
      if (assignee !== scope.userId) await this.requireMember(tx, workspaceId, assignee);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_recruit_tasks (id, workspace_id, application_id, candidate_id, title, notes, due_at, priority, assignee_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, body.applicationId ?? null, candidateId, body.title, body.notes ?? null, body.dueAt ?? null, body.priority, assignee, scope.userId],
      );
      if (assignee !== scope.userId) {
        await this.notifier.notify(tx, {
          userId: assignee,
          workspaceId,
          actorId: scope.userId,
          kind: 'recruit.task',
          title: `New task from ${await userName(tx, scope.userId)}`,
          body: body.title,
          actionUrl: this.access.pageUrl(scope, 'tasks'),
        });
      }
      return this.task(tx, workspaceId, id);
    });
  }

  async updateTask(actor: Actor, workspaceId: string, id: string, patch: z.infer<typeof taskPatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const current = await this.task(tx, workspaceId, id);
      if (![current.assigneeId, current.createdBy].includes(scope.userId) && !this.canSeeTeam(scope)) {
        throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the assignee or author can change this task');
      }
      if (patch.assigneeId && patch.assigneeId !== current.assigneeId) await this.requireMember(tx, workspaceId, patch.assigneeId);
      await tx.query(
        `UPDATE ats_recruit_tasks SET
            title = COALESCE($3, title),
            notes = CASE WHEN $4::boolean THEN $5 ELSE notes END,
            due_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE due_at END,
            priority = COALESCE($8, priority),
            assignee_id = COALESCE($9, assignee_id),
            status = COALESCE($10, status),
            completed_at = CASE WHEN $10 = 'done' THEN COALESCE(completed_at, now()) WHEN $10 IS NOT NULL THEN NULL ELSE completed_at END,
            updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, patch.title ?? null, 'notes' in patch, patch.notes ?? null, 'dueAt' in patch, patch.dueAt ?? null, patch.priority ?? null, patch.assigneeId ?? null, patch.status ?? null],
      );
      if (patch.assigneeId && patch.assigneeId !== current.assigneeId && patch.assigneeId !== scope.userId) {
        await this.notifier.notify(tx, {
          userId: patch.assigneeId,
          workspaceId,
          actorId: scope.userId,
          kind: 'recruit.task',
          title: 'A task was assigned to you',
          body: patch.title ?? current.title,
          actionUrl: this.access.pageUrl(scope, 'tasks'),
        });
      }
      return this.task(tx, workspaceId, id);
    });
  }

  async deleteTask(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const current = await this.task(tx, workspaceId, id);
      if (current.createdBy !== scope.userId && !this.canSeeTeam(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the author can delete this task');
      await tx.query(`DELETE FROM ats_recruit_tasks WHERE id = $1`, [id]);
    });
    return { ok: true };
  }

  // --- Job templates --------------------------------------------------------------------------------

  private requireTemplateEditor(scope: RecruitScope): void {
    this.access.require(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE, 'Only recruiters can manage job templates');
  }

  async listTemplates(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      return tx.query(`${TEMPLATE_SELECT} WHERE t.workspace_id = $1 AND t.deleted_at IS NULL ORDER BY t.use_count DESC, t.name`, [workspaceId]);
    });
  }

  private async template(tx: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await tx.query<{ id: string; name: string; payload: Record<string, unknown> }>(`${TEMPLATE_SELECT} WHERE t.id = $1 AND t.workspace_id = $2 AND t.deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Job template', id);
    return row;
  }

  async createTemplate(actor: Actor, workspaceId: string, body: z.infer<typeof templateBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireTemplateEditor(scope);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_job_templates (id, workspace_id, name, description, payload, created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
        [id, workspaceId, body.name, body.description ?? null, json(body.payload), scope.userId],
      );
      return this.template(tx, workspaceId, id);
    });
  }

  async updateTemplate(actor: Actor, workspaceId: string, id: string, patch: z.infer<typeof templatePatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireTemplateEditor(scope);
      await this.template(tx, workspaceId, id);
      await tx.query(
        `UPDATE ats_job_templates SET name = COALESCE($3, name), description = CASE WHEN $4::boolean THEN $5 ELSE description END,
                payload = COALESCE($6::jsonb, payload), updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, patch.name ?? null, 'description' in patch, patch.description ?? null, patch.payload ? json(patch.payload) : null],
      );
      return this.template(tx, workspaceId, id);
    });
  }

  async deleteTemplate(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.requireTemplateEditor(scope);
      const rows = await tx.query(`UPDATE ats_job_templates SET deleted_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Job template', id);
    });
    return { ok: true };
  }

  /** Copies the role definition of an existing job (not its opening-specific fields) into a template. */
  async saveJobAsTemplate(actor: Actor, workspaceId: string, jobId: string, body: z.infer<typeof saveAsTemplateBody>) {
    const job = (await this.jobs.get(actor, workspaceId, jobId)) as unknown as Record<string, unknown>;
    const payload: Record<string, unknown> = {};
    const shape = templatePayloadSchema.shape as Record<string, z.ZodType>;
    for (const field of TEMPLATE_FIELDS) {
      const value = job[field];
      if (value === undefined || value === null) continue;
      const parsed = shape[field]?.safeParse(value);
      if (parsed?.success) payload[field] = parsed.data;
    }
    return this.createTemplate(actor, workspaceId, { name: body.name, description: body.description ?? null, payload });
  }

  /** Creates a draft job from a template; the regular job service applies its own validation and permissions. */
  async createJobFromTemplate(actor: Actor, workspaceId: string, templateId: string, body: z.infer<typeof jobFromTemplateBody>) {
    const tpl = await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.jobs);
      this.access.require(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE, 'Only recruiters can create jobs');
      return this.template(tx, workspaceId, templateId);
    });
    const parsed = jobBodySchema.safeParse({
      ...tpl.payload,
      title: body.title,
      locations: body.locations ?? [],
      vacancies: body.vacancies ?? 1,
      hiringManagerId: body.hiringManagerId ?? null,
      requisitionId: body.requisitionId ?? null,
    });
    if (!parsed.success) {
      throw new ValidationError(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.') || 'template', i.message])));
    }
    const job = await this.jobs.create(actor, workspaceId, parsed.data);
    await this.sql.run((tx) => tx.query(`UPDATE ats_job_templates SET use_count = use_count + 1 WHERE id = $1`, [templateId]));
    return job;
  }

  // --- Public job feed --------------------------------------------------------------------------

  /** Published public jobs of one careers site, for Indeed/LinkedIn-style XML aggregators and JSON consumers. */
  async feed(companySlug: string) {
    return this.sql.read(async (tx) => {
      const [company] = await tx.query<{ workspaceId: string; name: string; slug: string; website: string | null }>(
        `SELECT workspace_id AS "workspaceId", name, slug, NULL::text AS website FROM ats_company_profiles WHERE lower(slug) = lower($1)`,
        [companySlug],
      );
      if (!company) throw new NotFoundError('Company', companySlug);
      const jobs = await tx.query<FeedJob>(
        `SELECT j.id, j.slug, j.title, j.summary, j.description, j.employment_type AS "employmentType", j.work_arrangement AS "workArrangement",
                j.locations, j.country, j.category, j.salary_min::float AS "salaryMin", j.salary_max::float AS "salaryMax", j.currency,
                j.salary_period AS "salaryPeriod", j.salary_visible AS "salaryVisible", j.published_at AS "publishedAt", j.closes_at AS "closesAt",
                d.name AS "departmentName"
           FROM ats_jobs j LEFT JOIN cfg_options d ON d.id = j.department_id
          WHERE j.workspace_id = $1 AND j.deleted_at IS NULL AND j.status = 'published' AND j.visibility = 'public'
            AND (j.closes_at IS NULL OR j.closes_at > now())
          ORDER BY j.published_at DESC NULLS LAST LIMIT 1000`,
        [company.workspaceId],
      );
      const url = (job: FeedJob) => this.comms.link(`/careers/companies/${encodeURIComponent(company.slug)}/jobs/${encodeURIComponent(job.slug)}`);
      return { company, jobs, url };
    });
  }

  async feedJson(companySlug: string) {
    const { company, jobs, url } = await this.feed(companySlug);
    return {
      company: { name: company.name, slug: company.slug, careersUrl: this.comms.link(`/careers/companies/${encodeURIComponent(company.slug)}`) },
      generatedAt: new Date().toISOString(),
      jobs: jobs.map((j) => ({
        id: j.id,
        title: j.title,
        url: url(j),
        summary: j.summary,
        description: j.description,
        department: j.departmentName,
        category: j.category,
        employmentType: j.employmentType,
        workArrangement: j.workArrangement,
        locations: j.locations,
        country: j.country,
        salary: j.salaryVisible && (j.salaryMin || j.salaryMax) ? { min: j.salaryMin, max: j.salaryMax, currency: j.currency, period: j.salaryPeriod } : null,
        publishedAt: j.publishedAt,
        closesAt: j.closesAt,
      })),
    };
  }

  async feedXml(companySlug: string): Promise<string> {
    const { company, jobs, url } = await this.feed(companySlug);
    const items = jobs.map((j) => {
      const salary = j.salaryVisible && (j.salaryMin || j.salaryMax) ? `${j.currency} ${[j.salaryMin, j.salaryMax].filter(Boolean).join('-')} per ${j.salaryPeriod}` : '';
      return [
        '  <job>',
        `    <title>${xml(j.title)}</title>`,
        `    <date>${xml(j.publishedAt ? new Date(j.publishedAt).toUTCString() : '')}</date>`,
        `    <referencenumber>${xml(j.id)}</referencenumber>`,
        `    <url>${xml(url(j))}</url>`,
        `    <company>${xml(company.name)}</company>`,
        `    <city>${xml(j.locations[0] ?? (j.workArrangement === 'remote' ? 'Remote' : ''))}</city>`,
        `    <country>${xml(j.country ?? '')}</country>`,
        `    <description>${xml(j.description || j.summary || '')}</description>`,
        `    <salary>${xml(salary)}</salary>`,
        `    <jobtype>${xml(j.employmentType.replace('_', '-'))}</jobtype>`,
        `    <category>${xml(j.category ?? j.departmentName ?? '')}</category>`,
        `    <remotetype>${xml(j.workArrangement === 'remote' ? 'Fully remote' : j.workArrangement === 'hybrid' ? 'Hybrid remote' : '')}</remotetype>`,
        '  </job>',
      ].join('\n');
    });
    return [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<source>',
      `  <publisher>${xml(company.name)}</publisher>`,
      `  <publisherurl>${escapeHtml(this.comms.link(`/careers/companies/${encodeURIComponent(company.slug)}`))}</publisherurl>`,
      `  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>`,
      ...items,
      '</source>',
      '',
    ].join('\n');
  }
}
