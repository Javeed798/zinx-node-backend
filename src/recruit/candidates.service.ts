import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../common/logger.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PeopleFileStore } from '../services/people/file-store.js';
import type { Actor } from '../types/actor.js';
import { createApplication, loadJob, matchFor, upsertCandidate } from './application-core.js';
import { audit, json, RECRUIT_SLUGS, recordEvent, uniqueStrings, userName } from './common.js';
import type { RecruitComms } from './comms.service.js';
import { duplicateSignals } from './intel/matching.js';
import { type ParsedResume, parseResume, RESUME_MIMES } from './intel/resume-parser.js';
import { canonicalSkill } from './intel/skills.js';
import { type BlindReview, redactCandidate } from './programs/blind-review.js';
import type { RecruitAccess, RecruitScope } from './recruit-access.js';
import type { candidatePatchBody } from './schemas.js';

/** A shared name alone (0.3) is common; flag only when an identifier also matches. */
const DUPLICATE_THRESHOLD = 0.5;

export type CandidateListQuery = { q?: string; tag?: string; source?: string; page?: number; pageSize?: number };

/** Maps a parsed resume onto candidate fields (only what the parser actually found). */
export function candidateFieldsFromResume(parsed: ParsedResume) {
  return {
    firstName: parsed.firstName ?? '',
    lastName: parsed.lastName ?? '',
    email: parsed.email ?? '',
    phone: parsed.phone,
    headline: parsed.headline,
    location: parsed.location,
    currentCompany: parsed.experience.find((e) => e.current)?.company ?? parsed.experience[0]?.company ?? null,
    currentDesignation: parsed.experience.find((e) => e.current)?.title ?? parsed.experience[0]?.title ?? null,
    totalExperienceYears: parsed.totalExperienceYears,
    skills: parsed.skills,
    education: parsed.education,
    experience: parsed.experience,
    certifications: parsed.certifications,
    links: Object.fromEntries(Object.entries(parsed.links).filter(([, v]) => Boolean(v))) as Record<string, string>,
  };
}

export class CandidatesService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly files: PeopleFileStore,
    private readonly comms: RecruitComms,
    private readonly logger: Logger,
    private readonly privacy?: { eraseCandidate(actor: Actor, workspaceId: string, candidateId: string, reason: string): Promise<unknown> },
    private readonly blind: BlindReview | null = null,
  ) {}

  /** Candidates whose every application this viewer can see is under blind review. */
  private async blindedCandidates(tx: SqlExecutor, scope: RecruitScope, candidateIds: readonly string[]): Promise<Set<string>> {
    if (!this.blind || candidateIds.length === 0) return new Set();
    const params: unknown[] = [candidateIds];
    let filter = '';
    if (!this.access.isRecruiter(scope)) {
      params.push((await this.access.visibleJobIds(tx, scope)) ?? [], await this.access.interviewApplicationIds(tx, scope));
      filter = 'AND (a.job_id = ANY($2::uuid[]) OR a.id = ANY($3::uuid[]))';
    }
    const apps = await tx.query<{ id: string; candidateId: string }>(
      `SELECT a.id, a.candidate_id AS "candidateId" FROM ats_applications a WHERE a.candidate_id = ANY($1::uuid[]) ${filter}`,
      params,
    );
    const blinded = await this.blind!.blinded(tx, scope, apps.map((a) => a.id));
    const out = new Set<string>();
    for (const id of candidateIds) {
      const own = apps.filter((a) => a.candidateId === id);
      if (own.length > 0 && own.every((a) => blinded.has(a.id))) out.add(id);
    }
    return out;
  }

  private async visibleCandidateFilter(tx: SqlExecutor, scope: RecruitScope, params: unknown[]): Promise<string | null> {
    if (this.access.isRecruiter(scope)) return null;
    const jobs = (await this.access.visibleJobIds(tx, scope)) ?? [];
    const apps = await this.access.interviewApplicationIds(tx, scope);
    params.push(jobs, apps);
    return `EXISTS (SELECT 1 FROM ats_applications va WHERE va.candidate_id = c.id AND (va.job_id = ANY($${params.length - 1}::uuid[]) OR va.id = ANY($${params.length}::uuid[])))`;
  }

  private async requireCandidate(tx: SqlExecutor, scope: RecruitScope, id: string): Promise<{ id: string; accountId: string | null; email: string }> {
    const params: unknown[] = [scope.workspaceId, id];
    const filter = await this.visibleCandidateFilter(tx, scope, params);
    const rows = await tx.query<{ id: string; accountId: string | null; email: string }>(
      `SELECT c.id, c.account_id AS "accountId", c.email FROM ats_candidates c
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL ${filter ? `AND ${filter}` : ''}`,
      params,
    );
    if (!rows[0]) throw new NotFoundError('Candidate', id);
    return rows[0];
  }

  async list(actor: Actor, workspaceId: string, query: CandidateListQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const params: unknown[] = [workspaceId];
      const where = ['c.workspace_id = $1', 'c.deleted_at IS NULL', 'c.merged_into_id IS NULL'];
      const filter = await this.visibleCandidateFilter(tx, scope, params);
      if (filter) where.push(filter);
      if (query.q) {
        params.push(`%${query.q}%`);
        const p = `$${params.length}`;
        where.push(`(c.first_name || ' ' || c.last_name ILIKE ${p} OR c.email ILIKE ${p} OR c.headline ILIKE ${p} OR c.current_company ILIKE ${p} OR array_to_string(c.skills,' ') ILIKE ${p})`);
      }
      if (query.tag) {
        params.push(query.tag);
        where.push(`$${params.length} = ANY(c.tags)`);
      }
      if (query.source) {
        params.push(query.source);
        where.push(`c.source = $${params.length}`);
      }
      const pageSize = Math.min(Math.max(query.pageSize ?? 25, 10), 200);
      const page = Math.max(query.page ?? 1, 1);
      const items = await tx.query(
        `SELECT c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.phone, c.photo_url AS "photoUrl", c.headline,
                c.current_company AS "currentCompany", c.location, c.total_experience_years::float AS "experienceYears", c.skills, c.tags,
                c.source, c.created_at AS "createdAt", c.account_id IS NOT NULL AS "hasAccount",
                (SELECT count(*)::int FROM ats_applications a WHERE a.candidate_id = c.id) AS "applicationCount",
                (SELECT max(a.match_score)::float FROM ats_applications a WHERE a.candidate_id = c.id) AS "bestScore",
                (SELECT max(a.last_activity_at) FROM ats_applications a WHERE a.candidate_id = c.id) AS "lastActivityAt",
                (SELECT json_agg(json_build_object('id', a.id, 'jobTitle', j.title, 'stage', s.name, 'status', a.status) ORDER BY a.applied_at DESC)
                   FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_pipeline_stages s ON s.id = a.stage_id
                  WHERE a.candidate_id = c.id) AS applications
           FROM ats_candidates c WHERE ${where.join(' AND ')}
          ORDER BY c.updated_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        params,
      ) as { id: string }[];
      const blindedIds = await this.blindedCandidates(tx, scope, items.map((i) => i.id));
      for (const item of items) if (blindedIds.has(item.id)) redactCandidate(item as Record<string, unknown>, item.id, false);
      const total = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_candidates c WHERE ${where.join(' AND ')}`, params);
      const tags = await tx.query<{ tag: string; n: number }>(
        `SELECT t AS tag, count(*)::int AS n FROM ats_candidates, unnest(tags) t WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY t ORDER BY n DESC LIMIT 50`,
        [workspaceId],
      );
      return { items, total: total[0]?.n ?? 0, page, pageSize, tags, canManage: this.access.isRecruiter(scope) };
    });
  }

  async detail(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.requireCandidate(tx, scope, id);
      const [candidate] = await tx.query(
        `SELECT c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.phone, c.photo_url AS "photoUrl", c.headline,
                c.current_company AS "currentCompany", c.current_designation AS "currentDesignation", c.location,
                c.total_experience_years::float AS "experienceYears", c.skills, c.education, c.experience, c.certifications, c.links,
                c.source, c.source_detail AS "sourceDetail", c.tags, c.owner_id AS "ownerId", c.created_at AS "createdAt",
                c.updated_at AS "updatedAt", c.account_id AS "accountId", c.consent_at AS "consentAt",
                p.summary, p.soft_skills AS "softSkills", p.projects, p.open_to_work AS "openToWork", p.portfolio_url AS "portfolioUrl",
                p.linkedin_url AS "linkedinUrl", p.github_url AS "githubUrl", p.website_url AS "websiteUrl",
                p.preferred_locations AS "preferredLocations", p.expected_salary::float AS "expectedSalary", p.salary_currency AS "salaryCurrency",
                p.notice_period_days AS "noticePeriodDays", p.employment_preferences AS "employmentPreferences"
           FROM ats_candidates c LEFT JOIN ats_candidate_profiles p ON p.account_id = c.account_id
          WHERE c.id = $1`,
        [id],
      );
      const params: unknown[] = [id];
      let appFilter = '';
      if (!this.access.isRecruiter(scope)) {
        params.push((await this.access.visibleJobIds(tx, scope)) ?? [], await this.access.interviewApplicationIds(tx, scope));
        appFilter = 'AND (a.job_id = ANY($2::uuid[]) OR a.id = ANY($3::uuid[]))';
      }
      const applications = await tx.query(
        `SELECT a.id, a.job_id AS "jobId", j.title AS "jobTitle", a.stage_id AS "stageId", s.name AS "stageName", s.category AS "stageCategory",
                s.color AS "stageColor", a.status, a.match_score::float AS "matchScore", a.rating, a.applied_at AS "appliedAt", a.source
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_pipeline_stages s ON s.id = a.stage_id
          WHERE a.candidate_id = $1 ${appFilter} ORDER BY a.applied_at DESC`,
        params,
      );
      const resumes = await this.resumeRows(tx, id, (candidate as { accountId?: string | null } | undefined)?.accountId ?? null);
      if (candidate && (await this.blindedCandidates(tx, scope, [id])).has(id)) {
        redactCandidate(candidate as Record<string, unknown>, id, await this.blind!.hideEducation(tx, workspaceId));
        return { ...(candidate as Record<string, unknown>), applications, resumes: [], canManage: false };
      }
      return { ...(candidate as Record<string, unknown>), applications, resumes, canManage: this.access.isRecruiter(scope) };
    });
  }

  private resumeRows(tx: SqlExecutor, candidateId: string, accountId: string | null) {
    return tx.query(
      `SELECT id, label, file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", is_primary AS "isPrimary", version,
              parse_status AS "parseStatus", parsed, created_at AS "createdAt"
         FROM ats_resumes WHERE (candidate_id = $1 OR ($2::uuid IS NOT NULL AND account_id = $2)) AND deleted_at IS NULL
        ORDER BY is_primary DESC, created_at DESC`,
      [candidateId, accountId],
    );
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof candidatePatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'Only recruiters can edit candidate profiles');
      await this.requireCandidate(tx, scope, id);
      const map: Record<string, [string, (v: unknown) => unknown]> = {
        firstName: ['first_name', (v) => v],
        lastName: ['last_name', (v) => v],
        email: ['email', (v) => String(v).toLowerCase()],
        phone: ['phone', (v) => v],
        headline: ['headline', (v) => v],
        currentCompany: ['current_company', (v) => v],
        currentDesignation: ['current_designation', (v) => v],
        location: ['location', (v) => v],
        totalExperienceYears: ['total_experience_years', (v) => v],
        skills: ['skills', (v) => uniqueStrings((v as string[]).map(canonicalSkill))],
        links: ['links', (v) => json(v)],
        source: ['source', (v) => v],
        sourceDetail: ['source_detail', (v) => v],
        tags: ['tags', (v) => uniqueStrings(v as string[])],
        education: ['education', (v) => json(v)],
        experience: ['experience', (v) => json(v)],
        ownerId: ['owner_id', (v) => v],
      };
      const sets: string[] = [];
      const params: unknown[] = [id];
      for (const [key, value] of Object.entries(body)) {
        const entry = map[key];
        if (!entry || value === undefined) continue;
        params.push(entry[1](value));
        const cast = ['links', 'education', 'experience'].includes(entry[0]) ? '::jsonb' : '';
        sets.push(`${entry[0]} = $${params.length}${cast}`);
      }
      if (sets.length === 0) return { ok: true };
      try {
        await tx.query(`UPDATE ats_candidates SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new ConflictError('CANDIDATE_EMAIL_TAKEN', 'Another candidate already uses this email');
        throw error;
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'candidate', entityId: id, action: 'updated', data: { fields: Object.keys(body) } });
      return { ok: true };
    });
  }

  private async storeResume(
    tx: SqlExecutor,
    workspaceId: string,
    candidateId: string,
    file: Express.Multer.File,
    parsed: { text: string; parsed: ParsedResume } | null,
    label?: string,
  ): Promise<string> {
    const saved = await this.files.save(workspaceId, file);
    const version = await tx.query<{ v: number }>(`SELECT COALESCE(max(version),0)::int + 1 AS v FROM ats_resumes WHERE candidate_id = $1`, [candidateId]);
    await tx.query(`UPDATE ats_resumes SET is_primary = false WHERE candidate_id = $1`, [candidateId]);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_resumes (id, candidate_id, workspace_id, label, file_name, mime_type, size_bytes, storage_key, is_primary, version,
          parse_status, parsed, parsed_text)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10,$11::jsonb,$12)`,
      [
        id,
        candidateId,
        workspaceId,
        label ?? 'Resume',
        saved.fileName,
        saved.mimeType,
        saved.sizeBytes,
        saved.storageKey,
        version[0]?.v ?? 1,
        parsed ? 'parsed' : 'failed',
        parsed ? json(parsed.parsed) : null,
        parsed?.text.slice(0, 200_000) ?? null,
      ],
    );
    return id;
  }

  private async tryParse(file: Express.Multer.File): Promise<{ text: string; parsed: ParsedResume } | null> {
    try {
      return await parseResume(file.buffer, file.mimetype);
    } catch (error) {
      this.logger.warn({ err: error, fileName: file.originalname }, 'resume parse failed');
      return null;
    }
  }

  private requireResumeFile(file: Express.Multer.File | undefined): Express.Multer.File {
    if (!file) throw new ValidationError({ file: 'Choose a resume to upload' });
    if (!RESUME_MIMES.has(file.mimetype)) throw new ValidationError({ file: 'Upload the resume as PDF, DOCX, DOC or TXT' });
    return file;
  }

  /** Upload a new resume version for an existing candidate; fills empty profile fields and refreshes match scores. */
  async uploadResume(actor: Actor, workspaceId: string, candidateId: string, upload: Express.Multer.File | undefined, applyParsed: boolean) {
    const file = this.requireResumeFile(upload);
    const parsed = await this.tryParse(file);
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE);
      await this.requireCandidate(tx, scope, candidateId);
      const resumeId = await this.storeResume(tx, workspaceId, candidateId, file, parsed);
      if (parsed && applyParsed) {
        const f = candidateFieldsFromResume(parsed.parsed);
        await tx.query(
          `UPDATE ats_candidates SET
              phone = COALESCE(phone, $2), headline = COALESCE(headline, $3), location = COALESCE(location, $4),
              current_company = COALESCE(current_company, $5), current_designation = COALESCE(current_designation, $6),
              total_experience_years = COALESCE(total_experience_years, $7),
              skills = (SELECT COALESCE(array_agg(DISTINCT s), '{}') FROM unnest(skills || $8::text[]) s),
              education = CASE WHEN jsonb_array_length(education) = 0 THEN $9::jsonb ELSE education END,
              experience = CASE WHEN jsonb_array_length(experience) = 0 THEN $10::jsonb ELSE experience END,
              certifications = CASE WHEN jsonb_array_length(certifications) = 0 THEN $11::jsonb ELSE certifications END,
              links = $12::jsonb || links, updated_at = now()
            WHERE id = $1`,
          [candidateId, f.phone, f.headline, f.location, f.currentCompany, f.currentDesignation, f.totalExperienceYears, f.skills, json(f.education), json(f.experience), json(f.certifications), json(f.links)],
        );
      }
      await this.refreshMatches(tx, workspaceId, candidateId);
      await recordEvent(tx, {
        workspaceId,
        applicationId: null,
        candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'resume_uploaded',
        data: { resumeId, fileName: file.originalname, parsed: Boolean(parsed) },
      });
      return { resumeId, parsed: parsed?.parsed ?? null };
    });
  }

  /** Parse a resume without saving it — powers "auto-fill from resume" in forms. */
  async previewParse(upload: Express.Multer.File | undefined) {
    const file = this.requireResumeFile(upload);
    const parsed = await this.tryParse(file);
    if (!parsed) throw new ValidationError({ file: 'We could not read text from this file. Try a text-based PDF or DOCX.' });
    return { parsed: parsed.parsed, fields: candidateFieldsFromResume(parsed.parsed) };
  }

  /** Create (or enrich) a candidate straight from a resume, optionally applying them to a job. */
  async importResume(
    actor: Actor,
    workspaceId: string,
    upload: Express.Multer.File | undefined,
    opts: { jobId?: string; email?: string; firstName?: string; lastName?: string; source?: string },
  ) {
    const file = this.requireResumeFile(upload);
    const parsed = await this.tryParse(file);
    const fields = parsed ? candidateFieldsFromResume(parsed.parsed) : null;
    const email = (opts.email ?? fields?.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ValidationError({ email: 'No email found in the resume — enter the candidate email to continue' });
    }
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'Only recruiters can import candidates');
      const firstName = opts.firstName || fields?.firstName || email.split('@')[0] || 'Candidate';
      const { id: candidateId, created } = await upsertCandidate(
        tx,
        workspaceId,
        { ...(fields ?? {}), firstName, lastName: opts.lastName ?? fields?.lastName ?? '', email, source: opts.source ?? 'sourced' },
        { createdBy: actor.userId },
      );
      const resumeId = await this.storeResume(tx, workspaceId, candidateId, file, parsed);
      let applicationId: string | null = null;
      if (opts.jobId) {
        await this.access.requireJobManager(tx, scope, opts.jobId);
        const job = await loadJob(tx, workspaceId, opts.jobId);
        const existing = await tx.query<{ id: string }>(`SELECT id FROM ats_applications WHERE job_id = $1 AND candidate_id = $2 AND status <> 'withdrawn'`, [job.id, candidateId]);
        applicationId =
          existing[0]?.id ??
          (await createApplication(tx, this.comms, {
            workspaceId,
            job,
            candidateId,
            accountId: null,
            actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
            source: opts.source ?? 'sourced',
            resumeId,
            notify: false,
          }));
      }
      return { candidateId, created, resumeId, applicationId, parsed: parsed?.parsed ?? null };
    });
  }

  async openResume(actor: Actor, workspaceId: string, resumeId: string) {
    const meta = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const rows = await tx.query<{ candidateId: string | null; accountId: string | null; storageKey: string; mimeType: string; fileName: string }>(
        `SELECT candidate_id AS "candidateId", account_id AS "accountId", storage_key AS "storageKey", mime_type AS "mimeType", file_name AS "fileName"
           FROM ats_resumes WHERE id = $1 AND deleted_at IS NULL`,
        [resumeId],
      );
      const row = rows[0];
      if (!row) throw new NotFoundError('Resume', resumeId);
      let candidateId = row.candidateId;
      if (!candidateId && row.accountId) {
        const c = await tx.query<{ id: string }>(`SELECT id FROM ats_candidates WHERE workspace_id = $1 AND account_id = $2 AND deleted_at IS NULL LIMIT 1`, [workspaceId, row.accountId]);
        candidateId = c[0]?.id ?? null;
      }
      if (!candidateId) throw new NotFoundError('Resume', resumeId);
      await this.requireCandidate(tx, scope, candidateId);
      if ((await this.blindedCandidates(tx, scope, [candidateId])).has(candidateId)) {
        throw new ConflictError('BLIND_REVIEW', 'Resumes are hidden during blind review');
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'resume', entityId: resumeId, action: 'viewed', data: { candidateId } });
      return row;
    });
    const stream = await this.files.open(meta.storageKey, meta.mimeType);
    if (!stream) throw new NotFoundError('Resume file', resumeId);
    return { ...stream, fileName: meta.fileName };
  }

  private async refreshMatches(tx: SqlExecutor, workspaceId: string, candidateId: string): Promise<void> {
    const apps = await tx.query<{ id: string; jobId: string; expectedSalary: number | null; currency: string | null }>(
      `SELECT id, job_id AS "jobId", expected_salary::float AS "expectedSalary", salary_currency AS currency
         FROM ats_applications WHERE candidate_id = $1 AND status = 'active'`,
      [candidateId],
    );
    for (const app of apps) {
      const job = await loadJob(tx, workspaceId, app.jobId);
      const report = await matchFor(tx, job, candidateId, { expectedSalary: app.expectedSalary, currency: app.currency });
      await tx.query(
        `UPDATE ats_applications SET match_score = $2, match_report = match_report || $3::jsonb, updated_at = now() WHERE id = $1`,
        [app.id, report.score, json(report)],
      );
    }
  }

  /** Side-by-side comparison of up to 4 applications (same or different jobs). */
  async compare(actor: Actor, workspaceId: string, applicationIds: string[]) {
    const ids = uniqueStrings(applicationIds).slice(0, 4);
    if (ids.length < 2) throw new ValidationError({ ids: 'Pick at least two candidates to compare' });
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      for (const id of ids) await this.access.requireApplication(tx, scope, id);
      const rows = await tx.query(
        `SELECT a.id, a.job_id AS "jobId", j.title AS "jobTitle", s.name AS "stageName", a.status, a.match_score::float AS "matchScore",
                a.match_report AS "matchReport", a.rating, a.expected_salary::float AS "expectedSalary", a.salary_currency AS "salaryCurrency",
                a.notice_period_days AS "noticePeriodDays", a.applied_at AS "appliedAt",
                c.id AS "candidateId", c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.photo_url AS "photoUrl", c.headline,
                c.current_company AS "currentCompany", c.current_designation AS "currentDesignation", c.location,
                c.total_experience_years::float AS "experienceYears", c.skills, c.education,
                (SELECT json_agg(json_build_object('recommendation', f.recommendation, 'overall', f.overall_score, 'authorId', f.author_id))
                   FROM ats_feedback f WHERE f.application_id = a.id AND f.status = 'submitted') AS feedback,
                (SELECT json_agg(json_build_object('name', asm.name, 'scorePct', v.score_pct))
                   FROM ats_assessment_invites v JOIN ats_assessments asm ON asm.id = v.assessment_id
                  WHERE v.application_id = a.id AND v.status IN ('submitted','graded')) AS assessments,
                (SELECT count(*)::int FROM ats_interviews i WHERE i.application_id = a.id AND i.status = 'completed') AS "interviewsCompleted"
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_candidates c ON c.id = a.candidate_id
           JOIN ats_pipeline_stages s ON s.id = a.stage_id
          WHERE a.id = ANY($1::uuid[])`,
        [ids],
      ) as { id: string; candidateId: string }[];
      if (this.blind) {
        const blinded = await this.blind.blinded(tx, scope, ids);
        this.blind.redactRows(rows, blinded, (r) => r.id, (r) => r.candidateId, await this.blind.hideEducation(tx, workspaceId));
      }
      return { items: ids.map((id) => rows.find((r) => r.id === id)).filter(Boolean) };
    });
  }

  async duplicates(actor: Actor, workspaceId: string, candidateId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE);
      const [me] = await tx.query<{ email: string; phone: string | null; firstName: string; lastName: string; linkedin: string | null }>(
        `SELECT email, phone, first_name AS "firstName", last_name AS "lastName", links->>'linkedin' AS linkedin FROM ats_candidates WHERE id = $1 AND workspace_id = $2`,
        [candidateId, workspaceId],
      );
      if (!me) throw new NotFoundError('Candidate', candidateId);
      const digits = (me.phone ?? '').replace(/\D/g, '').slice(-10);
      const candidates = await tx.query<{ id: string; email: string; phone: string | null; firstName: string; lastName: string; linkedin: string | null; headline: string | null; createdAt: string }>(
        `SELECT id, email, phone, first_name AS "firstName", last_name AS "lastName", links->>'linkedin' AS linkedin, headline, created_at AS "createdAt"
           FROM ats_candidates
          WHERE workspace_id = $1 AND id <> $2 AND deleted_at IS NULL AND merged_into_id IS NULL
            AND (lower(first_name || ' ' || last_name) = lower($3 || ' ' || $4)
                 OR ($5 <> '' AND right(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 10) = $5)
                 OR ($6::text IS NOT NULL AND links->>'linkedin' = $6)
                 OR split_part(lower(email), '@', 1) = split_part(lower($7), '@', 1))
          LIMIT 25`,
        [workspaceId, candidateId, me.firstName, me.lastName, digits, me.linkedin, me.email],
      );
      return candidates
        .map((c) => ({ ...c, ...duplicateSignals(me, c) }))
        .filter((c) => c.score >= DUPLICATE_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);
    });
  }

  /** Merge `duplicateId` into `primaryId`: applications, notes, resumes and history move over; the duplicate is retired. */
  async merge(actor: Actor, workspaceId: string, primaryId: string, duplicateId: string) {
    if (primaryId === duplicateId) throw new ValidationError({ duplicateId: 'Pick a different candidate' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'Only recruiters can merge candidates');
      const both = await tx.query<{ id: string; accountId: string | null }>(
        `SELECT id, account_id AS "accountId" FROM ats_candidates WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL AND merged_into_id IS NULL`,
        [workspaceId, [primaryId, duplicateId]],
      );
      if (both.length !== 2) throw new NotFoundError('Candidate');
      const conflicts = await tx.query<{ jobId: string }>(
        `SELECT d.job_id AS "jobId" FROM ats_applications d JOIN ats_applications p ON p.job_id = d.job_id AND p.candidate_id = $1 WHERE d.candidate_id = $2`,
        [primaryId, duplicateId],
      );
      if (conflicts.length > 0) {
        await tx.query(`UPDATE ats_applications SET status = 'withdrawn', withdrawn_at = COALESCE(withdrawn_at, now()), withdrawn_by = 'staff' WHERE candidate_id = $1 AND job_id = ANY($2::uuid[]) AND status = 'active'`, [
          duplicateId,
          conflicts.map((c) => c.jobId),
        ]);
      }
      await tx.query(
        `UPDATE ats_applications SET candidate_id = $1 WHERE candidate_id = $2 AND job_id NOT IN (SELECT job_id FROM ats_applications WHERE candidate_id = $1)`,
        [primaryId, duplicateId],
      );
      for (const table of ['ats_notes', 'ats_resumes', 'ats_application_events']) {
        await tx.query(`UPDATE ${table} SET candidate_id = $1 WHERE candidate_id = $2`, [primaryId, duplicateId]);
      }
      const dupAccount = both.find((b) => b.id === duplicateId)?.accountId ?? null;
      await tx.query(
        `UPDATE ats_candidates p SET
            account_id = COALESCE(p.account_id, $3),
            skills = (SELECT COALESCE(array_agg(DISTINCT s), '{}') FROM unnest(p.skills || d.skills) s),
            tags = (SELECT COALESCE(array_agg(DISTINCT t), '{}') FROM unnest(p.tags || d.tags) t),
            phone = COALESCE(p.phone, d.phone), headline = COALESCE(p.headline, d.headline), location = COALESCE(p.location, d.location),
            links = d.links || p.links, updated_at = now()
           FROM ats_candidates d WHERE p.id = $1 AND d.id = $2`,
        [primaryId, duplicateId, dupAccount],
      );
      await tx.query(`UPDATE ats_candidates SET merged_into_id = $1, account_id = NULL, updated_at = now() WHERE id = $2`, [primaryId, duplicateId]);
      await recordEvent(tx, {
        workspaceId,
        applicationId: null,
        candidateId: primaryId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'merged',
        data: { mergedCandidateId: duplicateId, conflictingJobs: conflicts.length },
      });
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'candidate', entityId: primaryId, action: 'merged', data: { duplicateId } });
      return { ok: true, primaryId };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    if (this.privacy) {
      await this.privacy.eraseCandidate(actor, workspaceId, id, 'Deleted from the candidate profile');
      return { ok: true };
    }
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.DELETE, 'You need delete permission to remove candidate data');
      const hired = await tx.query(`SELECT 1 FROM ats_applications WHERE candidate_id = $1 AND status = 'hired'`, [id]);
      if (hired[0]) throw new ConflictError('CANDIDATE_HIRED', 'Hired candidates are kept as part of the employee record');
      await tx.query(
        `UPDATE ats_candidates SET deleted_at = now(), first_name = 'Deleted', last_name = 'candidate', email = 'deleted+' || id || '@invalid',
                phone = NULL, photo_url = NULL, headline = NULL, links = '{}'::jsonb, education = '[]'::jsonb, experience = '[]'::jsonb
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
      );
      await tx.query(`UPDATE ats_applications SET status = 'withdrawn', withdrawn_at = COALESCE(withdrawn_at, now()), withdrawn_by = 'staff' WHERE candidate_id = $1 AND status = 'active'`, [id]);
      await tx.query(`UPDATE ats_resumes SET deleted_at = now() WHERE candidate_id = $1`, [id]);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'candidate', entityId: id, action: 'deleted', data: {} });
      return { ok: true };
    });
  }
}
