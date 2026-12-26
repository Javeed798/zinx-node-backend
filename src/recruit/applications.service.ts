import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import { toCsv } from '../services/people/extended/extended-access.js';
import type { Actor } from '../types/actor.js';
import { candidateFacingStatus, createApplication, loadJob, matchFor, stageByCategory, upsertCandidate } from './application-core.js';
import { audit, json, RECRUIT_SLUGS, recordEvent, uniqueStrings, userName } from './common.js';
import type { RecruitComms } from './comms.service.js';
import { type BlindReview, redactCandidate } from './programs/blind-review.js';
import type { RecruitAccess, RecruitScope } from './recruit-access.js';
import type { applicationListQuery, bulkBody, createApplicationBody, moveBody, noteBody, rejectBody } from './schemas.js';

export const LIST_SELECT = `
  SELECT a.id, a.job_id AS "jobId", j.title AS "jobTitle", a.stage_id AS "stageId", s.name AS "stageName", s.category AS "stageCategory",
         s.color AS "stageColor", a.status, a.source, a.match_score::float AS "matchScore", a.rating, a.knockout_failed AS "knockoutFailed", a.withdrawn_by AS "withdrawnBy",
         a.applied_at AS "appliedAt", a.stage_changed_at AS "stageChangedAt", a.last_activity_at AS "lastActivityAt",
         a.recruiter_id AS "recruiterId", trim(concat_ws(' ', ru.first_name, ru.last_name)) AS "recruiterName",
         c.id AS "candidateId", c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.phone, c.photo_url AS "photoUrl",
         c.headline, c.current_company AS "currentCompany", c.location, c.total_experience_years::float AS "experienceYears",
         c.skills, c.tags, a.expected_salary::float AS "expectedSalary", a.salary_currency AS "salaryCurrency"
    FROM ats_applications a
    JOIN ats_jobs j ON j.id = a.job_id
    JOIN ats_candidates c ON c.id = a.candidate_id
    JOIN ats_pipeline_stages s ON s.id = a.stage_id
    LEFT JOIN core_users ru ON ru.id = a.recruiter_id`;

export class ApplicationsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly blind: BlindReview | null = null,
  ) {}

  private async listWhere(tx: SqlExecutor, scope: RecruitScope, query: z.infer<typeof applicationListQuery>) {
    const params: unknown[] = [scope.workspaceId];
    const where = ['a.workspace_id = $1'];
    if (!this.access.isRecruiter(scope)) {
      const jobs = (await this.access.visibleJobIds(tx, scope)) ?? [];
      const apps = await this.access.interviewApplicationIds(tx, scope);
      params.push(jobs, apps);
      where.push(`(a.job_id = ANY($2::uuid[]) OR a.id = ANY($3::uuid[]))`);
    }
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (query.jobId) add('a.job_id = ?', query.jobId);
    if (query.stageId) add('a.stage_id = ?', query.stageId);
    if (query.category) add('s.category = ?', query.category);
    if (query.status && query.status !== 'all') add('a.status = ?', query.status);
    else if (!query.status) where.push(`a.status = 'active'`);
    if (query.minScore !== undefined) add('COALESCE(a.match_score,0) >= ?', query.minScore);
    if (query.source) add('a.source = ?', query.source);
    if (query.recruiterId) add('a.recruiter_id = ?', query.recruiterId);
    if (query.q) {
      params.push(`%${query.q}%`);
      const p = `$${params.length}`;
      where.push(`(c.first_name || ' ' || c.last_name ILIKE ${p} OR c.email ILIKE ${p} OR j.title ILIKE ${p} OR array_to_string(c.skills,' ') ILIKE ${p} OR c.headline ILIKE ${p})`);
    }
    return { params, where: where.join(' AND ') };
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof applicationListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const { params, where } = await this.listWhere(tx, scope, query);
      const pageSize = [20, 50, 100, 200].includes(query.pageSize ?? 0) ? (query.pageSize as number) : 50;
      const page = query.page ?? 1;
      const order =
        query.sort === 'score'
          ? 'a.match_score DESC NULLS LAST'
          : query.sort === 'name'
            ? 'c.first_name, c.last_name'
            : query.sort === 'stage'
              ? 's.position, a.stage_changed_at DESC'
              : 'a.applied_at DESC';
      const items = await tx.query<{ id: string; candidateId: string }>(`${LIST_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
      if (this.blind) {
        const blinded = await this.blind.blinded(tx, scope, items.map((i) => i.id));
        this.blind.redactRows(items, blinded, (i) => i.id, (i) => i.candidateId, await this.blind.hideEducation(tx, workspaceId));
      }
      const total = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_candidates c ON c.id = a.candidate_id
           JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE ${where}`,
        params,
      );
      return { items, total: total[0]?.n ?? 0, page, pageSize, canManage: this.access.isRecruiter(scope) };
    });
  }

  async detail(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, id);
      const [row] = await tx.query(
        `${LIST_SELECT.replace('SELECT a.id,', `SELECT a.answers, a.cover_letter AS "coverLetter", a.match_report AS "matchReport",
            a.profile_snapshot AS "profileSnapshot", a.documents, a.notice_period_days AS "noticePeriodDays", a.resume_id AS "resumeId",
            a.rejection_reason_id AS "rejectionReasonId", rr.label AS "rejectionReason", a.rejection_note AS "rejectionNote",
            a.account_id AS "accountId", j.questions AS "jobQuestions", j.scorecard AS "jobScorecard", j.interview_plan AS "interviewPlan",
            a.id,`).replace('LEFT JOIN core_users ru', 'LEFT JOIN ats_rejection_reasons rr ON rr.id = a.rejection_reason_id LEFT JOIN core_users ru')}
          WHERE a.id = $1`,
        [id],
      );
      const [candidate] = await tx.query(
        `SELECT c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.phone, c.photo_url AS "photoUrl", c.headline,
                c.current_company AS "currentCompany", c.current_designation AS "currentDesignation", c.location,
                c.total_experience_years::float AS "experienceYears", c.skills, c.education, c.experience, c.certifications, c.links,
                c.source, c.source_detail AS "sourceDetail", c.tags, c.created_at AS "createdAt", c.account_id AS "accountId",
                p.summary, p.soft_skills AS "softSkills", p.projects, p.portfolio_url AS "portfolioUrl", p.linkedin_url AS "linkedinUrl",
                p.github_url AS "githubUrl", p.website_url AS "websiteUrl", p.preferred_locations AS "preferredLocations",
                p.employment_preferences AS "employmentPreferences", p.notice_period_days AS "profileNoticePeriod"
           FROM ats_candidates c LEFT JOIN ats_candidate_profiles p ON p.account_id = c.account_id
          WHERE c.id = $1`,
        [app.candidateId],
      );
      const resumes = await tx.query(
        `SELECT id, label, file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", is_primary AS "isPrimary",
                version, parse_status AS "parseStatus", created_at AS "createdAt"
           FROM ats_resumes WHERE (candidate_id = $1 OR ($2::uuid IS NOT NULL AND account_id = $2)) AND deleted_at IS NULL
          ORDER BY (id = $3) DESC, created_at DESC`,
        [app.candidateId, app.accountId, (row as { resumeId?: string } | undefined)?.resumeId ?? null],
      );
      const stages = await tx.query(
        `SELECT id, name, category, position, color FROM ats_pipeline_stages WHERE job_id = $1 AND deleted_at IS NULL ORDER BY position`,
        [app.jobId],
      );
      const otherApplications = await tx.query(
        `SELECT a.id, j.title AS "jobTitle", s.name AS "stageName", a.status, a.applied_at AS "appliedAt"
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_pipeline_stages s ON s.id = a.stage_id
          WHERE a.candidate_id = $1 AND a.id <> $2 ORDER BY a.applied_at DESC`,
        [app.candidateId, id],
      );
      const interviews = await tx.query(
        `SELECT i.id, i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone,
                i.candidate_response AS "candidateResponse", i.room_status AS "roomStatus", i.coding_enabled AS "codingEnabled",
                COALESCE(json_agg(json_build_object('userId', p.user_id, 'role', p.role, 'name', trim(concat_ws(' ', u.first_name, u.last_name))))
                  FILTER (WHERE p.user_id IS NOT NULL), '[]') AS interviewers
           FROM ats_interviews i
           LEFT JOIN ats_interview_participants p ON p.interview_id = i.id
           LEFT JOIN core_users u ON u.id = p.user_id
          WHERE i.application_id = $1 GROUP BY i.id ORDER BY i.starts_at NULLS LAST`,
        [id],
      );
      const assessments = await tx.query(
        `SELECT v.id, a.name, v.status, v.score_pct::float AS "scorePct", v.final_score::float AS "finalScore", v.max_score::float AS "maxScore",
                v.expires_at AS "expiresAt", v.submitted_at AS "submittedAt", v.integrity
           FROM ats_assessment_invites v JOIN ats_assessments a ON a.id = v.assessment_id
          WHERE v.application_id = $1 ORDER BY v.created_at DESC`,
        [id],
      );
      const offers = await tx.query(
        `SELECT id, version, status, job_title AS "jobTitle", base_salary::float AS "baseSalary", currency, joining_date AS "joiningDate",
                expires_at AS "expiresAt", sent_at AS "sentAt", responded_at AS "respondedAt"
           FROM ats_offers WHERE application_id = $1 ORDER BY version DESC`,
        [id],
      );
      const hire = await tx.query(
        `SELECT employee_id AS "employeeId", hired_at AS "hiredAt", linked_existing AS "linkedExisting" FROM ats_hires WHERE application_id = $1`,
        [id],
      );
      const roles = await this.access.jobRoles(tx, app.jobId, scope.userId);
      const blind = this.blind ? await this.blind.state(tx, scope, id) : null;
      if (blind?.active) {
        const hideEducation = await this.blind!.hideEducation(tx, workspaceId);
        redactCandidate(row as Record<string, unknown>, app.candidateId, hideEducation);
        if (candidate) redactCandidate(candidate as Record<string, unknown>, app.candidateId, hideEducation);
        Object.assign(row as Record<string, unknown>, { profileSnapshot: {}, documents: [], resumeId: null });
        resumes.length = 0;
      }
      return {
        ...(row as Record<string, unknown>),
        candidate,
        blind,
        resumes,
        stages,
        otherApplications,
        interviews,
        assessments,
        offers,
        hire: hire[0] ?? null,
        permissions: {
          canMove: this.access.isRecruiter(scope) || (this.access.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE) && roles.length > 0),
          canManage: this.access.isRecruiter(scope),
          canSchedule: this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE),
          canOffer: this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.UPDATE),
          canAssess: this.access.can(scope, RECRUIT_SLUGS.assessments, AccessLevel.WRITE),
          isInterviewerOnly: !this.access.isRecruiter(scope) && roles.length === 0,
        },
      };
    });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof createApplicationBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.access.requireJobManager(tx, scope, body.jobId);
      const job = await loadJob(tx, workspaceId, body.jobId);
      let candidateId = body.candidateId ?? null;
      if (candidateId) {
        const exists = await tx.query(`SELECT id FROM ats_candidates WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [candidateId, workspaceId]);
        if (!exists[0]) throw new NotFoundError('Candidate', candidateId);
      } else if (body.candidate) {
        const created = await upsertCandidate(tx, workspaceId, { ...body.candidate, lastName: body.candidate.lastName ?? '' }, { createdBy: actor.userId });
        candidateId = created.id;
      } else {
        throw new ValidationError({ candidate: 'Pick an existing candidate or enter candidate details' });
      }
      const accountRows = await tx.query<{ accountId: string | null }>(`SELECT account_id AS "accountId" FROM ats_candidates WHERE id = $1`, [candidateId]);
      const resume = await tx.query<{ id: string }>(
        `SELECT id FROM ats_resumes WHERE candidate_id = $1 AND deleted_at IS NULL ORDER BY is_primary DESC, created_at DESC LIMIT 1`,
        [candidateId],
      );
      const id = await createApplication(tx, this.comms, {
        workspaceId,
        job,
        candidateId,
        accountId: accountRows[0]?.accountId ?? null,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        source: body.source ?? body.candidate?.source ?? 'sourced',
        stageId: body.stageId ?? null,
        resumeId: resume[0]?.id ?? null,
        coverLetter: body.coverLetter ?? null,
        notify: false,
      });
      return { id };
    });
  }

  /**
   * A withdrawal made by the candidate is their decision: staff cannot move or reject the
   * application afterwards (that would re-open it or email a rejection); re-applying reopens it.
   * Withdrawals a recruiter recorded by moving to the Withdrawn stage stay reversible.
   */
  private async assertNotCandidateWithdrawn(tx: SqlExecutor, app: { id: string; status: string }): Promise<void> {
    if (app.status !== 'withdrawn') return;
    const [row] = await tx.query<{ withdrawnBy: string | null }>(`SELECT withdrawn_by AS "withdrawnBy" FROM ats_applications WHERE id = $1`, [app.id]);
    if (row?.withdrawnBy === 'candidate') {
      throw new ConflictError('APPLICATION_WITHDRAWN', 'The candidate withdrew this application. It reopens if they apply again.');
    }
  }

  /** Core stage move shared by single, bulk and drag-and-drop moves. */
  private async moveInTx(
    tx: SqlExecutor,
    scope: RecruitScope,
    applicationId: string,
    stageId: string,
    opts: { note?: string | null; notify?: boolean; templateId?: string; actorName: string; expectedStageId?: string },
  ): Promise<void> {
    const app = await this.access.requireApplication(tx, scope, applicationId, { lock: true });
    await this.access.requireJobManager(tx, scope, app.jobId);
    if (opts.expectedStageId && opts.expectedStageId !== app.stageId) {
      throw new ConflictError('STALE_STAGE', 'Someone else moved this candidate. Refresh to see the latest stage.', { currentStageId: app.stageId });
    }
    const stageRows = await tx.query<{ id: string; name: string; category: string; autoTemplate: string | null }>(
      `SELECT id, name, category, auto_template AS "autoTemplate" FROM ats_pipeline_stages WHERE id = $1 AND job_id = $2 AND deleted_at IS NULL`,
      [stageId, app.jobId],
    );
    const stage = stageRows[0];
    if (!stage) throw new ValidationError({ stageId: 'That stage does not belong to this job' });
    if (app.stageId === stageId) return;
    if (app.status === 'hired') throw new ConflictError('ALREADY_HIRED', 'This candidate has already been hired');
    await this.assertNotCandidateWithdrawn(tx, app);
    if (stage.category === 'hired') {
      throw new ConflictError('USE_HIRE_FLOW', 'Use "Hire" to convert the candidate into an employee — it moves them to Hired automatically');
    }
    if (stage.category === 'rejected') {
      await this.rejectInTx(tx, scope, applicationId, { note: opts.note ?? null, notify: opts.notify ?? false, actorName: opts.actorName });
      return;
    }
    const status = stage.category === 'withdrawn' ? 'withdrawn' : 'active';
    if (app.status === 'rejected') {
      await this.comms.outbox.cancelPending(tx, { applicationId, category: 'rejected' }, 'Cancelled: candidate moved out of Rejected');
    }
    await tx.query(
      `UPDATE ats_applications SET stage_id = $2, status = $3, stage_changed_at = now(), updated_at = now(),
              withdrawn_at = CASE WHEN $3 = 'withdrawn' THEN now() ELSE NULL END,
              withdrawn_by = CASE WHEN $3 = 'withdrawn' THEN 'staff' ELSE NULL END,
              rejected_at = NULL, rejection_reason_id = NULL, rejection_note = NULL
        WHERE id = $1`,
      [applicationId, stageId, status],
    );
    await recordEvent(tx, {
      workspaceId: scope.workspaceId,
      applicationId,
      candidateId: app.candidateId,
      actor: { type: 'user', id: scope.userId, name: opts.actorName },
      type: stage.category === 'shortlisted' ? 'shortlisted' : 'stage_changed',
      fromStageId: app.stageId,
      toStageId: stageId,
      data: { stageName: stage.name, note: opts.note ?? null },
    });
    if (opts.note) await this.insertNote(tx, scope, app.candidateId, applicationId, opts.note, 'note', 'team', []);
    if (app.accountId) {
      await this.comms.notifyCandidate(tx, app.accountId, {
        workspaceId: scope.workspaceId,
        kind: 'application_status',
        title: `Application update: ${candidateFacingStatus(stage.category, status)}`,
        actionUrl: `/careers/me/applications/${applicationId}`,
      });
    }
    const template = opts.templateId ?? (opts.notify ? stage.autoTemplate : null);
    if (opts.notify && template) {
      await this.comms.send(tx, {
        workspaceId: scope.workspaceId,
        category: template,
        templateId: opts.templateId ?? null,
        applicationId,
        sentBy: scope.userId,
        inApp: null,
      });
    }
  }

  private async rejectInTx(
    tx: SqlExecutor,
    scope: RecruitScope,
    applicationId: string,
    opts: { reasonId?: string | null; note?: string | null; notify: boolean; templateId?: string; delayHours?: number; actorName: string },
  ): Promise<void> {
    const app = await this.access.requireApplication(tx, scope, applicationId, { lock: true });
    await this.access.requireJobManager(tx, scope, app.jobId);
    if (app.status === 'hired') throw new ConflictError('ALREADY_HIRED', 'Hired candidates cannot be rejected');
    await this.assertNotCandidateWithdrawn(tx, app);
    const rejected = await stageByCategory(tx, scope.workspaceId, app.jobId, 'rejected');
    if (!rejected) throw new ConflictError('NO_REJECTED_STAGE', 'This pipeline has no Rejected stage');
    if (opts.reasonId) {
      const reason = await tx.query(`SELECT id FROM ats_rejection_reasons WHERE id = $1 AND workspace_id = $2`, [opts.reasonId, scope.workspaceId]);
      if (!reason[0]) throw new ValidationError({ reasonId: 'Unknown rejection reason' });
    }
    await tx.query(
      `UPDATE ats_applications SET stage_id = $2, status = 'rejected', rejected_at = now(), stage_changed_at = now(),
              rejection_reason_id = $3, rejection_note = $4, updated_at = now() WHERE id = $1`,
      [applicationId, rejected.id, opts.reasonId ?? null, opts.note ?? null],
    );
    await recordEvent(tx, {
      workspaceId: scope.workspaceId,
      applicationId,
      candidateId: app.candidateId,
      actor: { type: 'user', id: scope.userId, name: opts.actorName },
      type: 'rejected',
      fromStageId: app.stageId,
      toStageId: rejected.id,
      data: { reasonId: opts.reasonId ?? null, note: opts.note ?? null, notified: opts.notify },
    });
    if (opts.notify) {
      await this.comms.send(tx, {
        workspaceId: scope.workspaceId,
        category: 'rejected',
        templateId: opts.templateId ?? null,
        applicationId,
        sentBy: scope.userId,
        delayMs: (opts.delayHours ?? 0) * 3_600_000 || 250,
        inApp: { title: 'Application update', actionUrl: `/careers/me/applications/${applicationId}`, kind: 'application_status' },
      });
    } else if (app.accountId) {
      await this.comms.notifyCandidate(tx, app.accountId, {
        workspaceId: scope.workspaceId,
        kind: 'application_status',
        title: 'Application update: Not selected',
        actionUrl: `/careers/me/applications/${applicationId}`,
      });
    }
  }

  async move(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof moveBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.moveInTx(tx, scope, id, body.stageId, {
        note: body.note,
        notify: body.notify,
        templateId: body.templateId,
        expectedStageId: body.expectedStageId,
        actorName: await userName(tx, actor.userId),
      });
      return { ok: true };
    });
  }

  async reject(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof rejectBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.rejectInTx(tx, scope, id, { ...body, actorName: await userName(tx, actor.userId) });
      return { ok: true };
    });
  }

  async bulk(actor: Actor, workspaceId: string, body: z.infer<typeof bulkBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const actorName = await userName(tx, actor.userId);
      const results: { id: string; ok: boolean; error?: string }[] = [];
      // Deterministic lock order: concurrent bulk operations over overlapping sets cannot deadlock.
      const ids = [...new Set(body.applicationIds)].sort();
      for (const id of ids) {
        try {
          await tx.query('SAVEPOINT bulk_item');
          if (body.action === 'move') {
            if (!body.stageId) throw new ValidationError({ stageId: 'Pick a stage' });
            await this.moveInTx(tx, scope, id, body.stageId, { note: body.note, notify: body.notify, templateId: body.templateId, actorName });
          } else if (body.action === 'shortlist') {
            const app = await this.access.requireApplication(tx, scope, id);
            const stage = await stageByCategory(tx, workspaceId, app.jobId, 'shortlisted');
            if (!stage) throw new ConflictError('NO_SHORTLIST_STAGE', 'No shortlist stage in this pipeline');
            await this.moveInTx(tx, scope, id, stage.id, { note: body.note, notify: body.notify, actorName });
          } else if (body.action === 'reject') {
            await this.rejectInTx(tx, scope, id, { reasonId: body.reasonId, note: body.note, notify: body.notify, templateId: body.templateId, actorName });
          } else if (body.action === 'assign') {
            const app = await this.access.requireApplication(tx, scope, id);
            await this.access.requireJobManager(tx, scope, app.jobId);
            await tx.query(`UPDATE ats_applications SET recruiter_id = $2, updated_at = now() WHERE id = $1`, [id, body.recruiterId ?? null]);
            await recordEvent(tx, { workspaceId, applicationId: id, candidateId: app.candidateId, actor: { type: 'user', id: actor.userId, name: actorName }, type: 'assigned', data: { recruiterId: body.recruiterId ?? null } });
          } else if (body.action === 'tag') {
            const app = await this.access.requireApplication(tx, scope, id);
            await tx.query(
              `UPDATE ats_candidates SET tags = (SELECT array_agg(DISTINCT t) FROM unnest(tags || $2::text[]) t), updated_at = now() WHERE id = $1`,
              [app.candidateId, uniqueStrings(body.tags ?? [])],
            );
          } else if (body.action === 'email') {
            if (!body.templateId && (!body.subject || !body.body)) throw new ValidationError({ body: 'Pick a template or write a message' });
            const app = await this.access.requireApplication(tx, scope, id);
            await this.comms.send(tx, {
              workspaceId,
              category: 'custom',
              applicationId: id,
              templateId: body.templateId ?? null,
              subject: body.subject ?? null,
              body: body.body ?? null,
              sentBy: actor.userId,
            });
            await recordEvent(tx, { workspaceId, applicationId: id, candidateId: app.candidateId, actor: { type: 'user', id: actor.userId, name: actorName }, type: 'email', data: { subject: body.subject ?? null, templateId: body.templateId ?? null } });
          }
          await tx.query('RELEASE SAVEPOINT bulk_item');
          results.push({ id, ok: true });
        } catch (error) {
          await tx.query('ROLLBACK TO SAVEPOINT bulk_item');
          results.push({ id, ok: false, error: error instanceof Error ? error.message : 'Failed' });
        }
      }
      return { results, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
    });
  }

  async patch(actor: Actor, workspaceId: string, id: string, body: { recruiterId?: string | null; rating?: number | null }) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, id);
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (body.recruiterId !== undefined) {
        await tx.query(`UPDATE ats_applications SET recruiter_id = $2, updated_at = now() WHERE id = $1`, [id, body.recruiterId]);
        await recordEvent(tx, { workspaceId, applicationId: id, candidateId: app.candidateId, actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) }, type: 'assigned', data: { recruiterId: body.recruiterId } });
        if (body.recruiterId) {
          await this.notifier.notify(tx, {
            userId: body.recruiterId,
            workspaceId,
            title: 'You were assigned a candidate',
            kind: 'recruit.assigned',
            actionUrl: this.access.pageUrl(scope, `candidates/${app.candidateId}?application=${id}`),
            actorId: actor.userId,
          });
        }
      }
      if (body.rating !== undefined) await tx.query(`UPDATE ats_applications SET rating = $2, updated_at = now() WHERE id = $1`, [id, body.rating]);
      return { ok: true };
    });
  }

  async rematch(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, id);
      const job = await loadJob(tx, workspaceId, app.jobId);
      const [row] = await tx.query<{ expectedSalary: number | null; currency: string | null; answers: { questionId: string; value: unknown }[] }>(
        `SELECT expected_salary::float AS "expectedSalary", salary_currency AS currency, answers FROM ats_applications WHERE id = $1`,
        [id],
      );
      const report = await matchFor(tx, job, app.candidateId, { expectedSalary: row?.expectedSalary ?? null, currency: row?.currency ?? null });
      await tx.query(`UPDATE ats_applications SET match_score = $2, match_report = $3::jsonb, updated_at = now() WHERE id = $1`, [id, report.score, json(report)]);
      await recordEvent(tx, { workspaceId, applicationId: id, candidateId: app.candidateId, actor: { type: 'system', id: null, name: 'Candidate intelligence' }, type: 'ai_match', data: { score: report.score, band: report.band, requestedBy: actor.userId } });
      return report;
    });
  }

  private async insertNote(tx: SqlExecutor, scope: RecruitScope, candidateId: string, applicationId: string | null, body: string, kind: string, visibility: string, mentions: string[]) {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_notes (id, workspace_id, candidate_id, application_id, author_id, kind, visibility, body, mentions)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, scope.workspaceId, candidateId, applicationId, scope.userId, kind, visibility, body, mentions],
    );
    return id;
  }

  async addNote(actor: Actor, workspaceId: string, candidateId: string, body: z.infer<typeof noteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.READ);
      if (body.applicationId) {
        await this.access.requireApplication(tx, scope, body.applicationId);
      } else if (!this.access.isRecruiter(scope)) {
        throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Attach the note to an application you can access');
      }
      const id = await this.insertNote(tx, scope, candidateId, body.applicationId ?? null, body.body, body.kind, body.visibility, body.mentions);
      await recordEvent(tx, {
        workspaceId,
        applicationId: body.applicationId ?? null,
        candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: body.kind,
        data: { noteId: id, visibility: body.visibility, preview: body.visibility === 'private' ? null : body.body.slice(0, 140) },
      });
      for (const userId of body.mentions) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId,
          title: 'You were mentioned on a candidate',
          body: body.body.slice(0, 200),
          kind: 'recruit.mention',
          actionUrl: this.access.pageUrl(scope, `candidates/${candidateId}${body.applicationId ? `?application=${body.applicationId}` : ''}`),
          actorId: actor.userId,
        });
      }
      return { id };
    });
  }

  async notes(actor: Actor, workspaceId: string, candidateId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const visibleApps = this.access.isRecruiter(scope)
        ? null
        : [
            ...(await tx.query<{ id: string }>(
              `SELECT a.id FROM ats_applications a WHERE a.candidate_id = $1 AND (a.job_id = ANY($2::uuid[]) OR a.id = ANY($3::uuid[]))`,
              [candidateId, (await this.access.visibleJobIds(tx, scope)) ?? [], await this.access.interviewApplicationIds(tx, scope)],
            )),
          ].map((r) => r.id);
      return tx.query(
        `SELECT n.id, n.application_id AS "applicationId", n.kind, n.visibility, n.body, n.mentions, n.created_at AS "createdAt",
                n.author_id AS "authorId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "authorName", j.title AS "jobTitle"
           FROM ats_notes n JOIN core_users u ON u.id = n.author_id
           LEFT JOIN ats_applications a ON a.id = n.application_id LEFT JOIN ats_jobs j ON j.id = a.job_id
          WHERE n.workspace_id = $1 AND n.candidate_id = $2 AND n.deleted_at IS NULL
            AND (n.visibility = 'team' OR n.author_id = $3)
            AND ($4::uuid[] IS NULL OR n.application_id = ANY($4::uuid[]))
          ORDER BY n.created_at DESC`,
        [workspaceId, candidateId, actor.userId, visibleApps],
      );
    });
  }

  async deleteNote(actor: Actor, workspaceId: string, noteId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const rows = await tx.query<{ authorId: string }>(`SELECT author_id AS "authorId" FROM ats_notes WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [noteId, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Note', noteId);
      if (rows[0].authorId !== actor.userId && !this.access.isRecruiter(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You can only delete your own notes');
      await tx.query(`UPDATE ats_notes SET deleted_at = now() WHERE id = $1`, [noteId]);
      return { ok: true };
    });
  }

  async events(actor: Actor, workspaceId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.access.requireApplication(tx, scope, applicationId);
      return tx.query(
        `SELECT e.id, e.type, e.actor_type AS "actorType", e.actor_id AS "actorId", e.actor_name AS "actorName", e.data,
                e.from_stage_id AS "fromStageId", fs.name AS "fromStage", e.to_stage_id AS "toStageId", ts.name AS "toStage", e.created_at AS "createdAt"
           FROM ats_application_events e
           LEFT JOIN ats_pipeline_stages fs ON fs.id = e.from_stage_id
           LEFT JOIN ats_pipeline_stages ts ON ts.id = e.to_stage_id
          WHERE e.application_id = $1 AND NOT (e.type IN ('note','comment') AND e.data->>'visibility' = 'private' AND e.actor_id IS DISTINCT FROM $2)
          ORDER BY e.created_at DESC LIMIT 500`,
        [applicationId, actor.userId],
      );
    });
  }

  async export(actor: Actor, workspaceId: string, query: z.infer<typeof applicationListQuery>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'Only recruiters can export candidate data');
      const { params, where } = await this.listWhere(tx, scope, { ...query, status: query.status ?? 'all' });
      const rows = await tx.query<Record<string, unknown>>(`${LIST_SELECT} WHERE ${where} ORDER BY a.applied_at DESC LIMIT 20000`, params);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'applications', entityId: null, action: 'exported', data: { count: rows.length, filters: query } });
      return toCsv(
        ['Candidate', 'Email', 'Phone', 'Job', 'Stage', 'Status', 'Match score', 'Rating', 'Source', 'Experience (yrs)', 'Location', 'Skills', 'Applied at', 'Recruiter'],
        rows.map((r) => [
          `${r.firstName} ${r.lastName}`.trim(),
          r.email,
          r.phone,
          r.jobTitle,
          r.stageName,
          r.status,
          r.matchScore,
          r.rating,
          r.source,
          r.experienceYears,
          r.location,
          Array.isArray(r.skills) ? (r.skills as string[]).join('; ') : '',
          r.appliedAt,
          r.recruiterName,
        ]),
      );
    });
  }
}
