import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import { candidateFacingStatus, createApplication, hiringTeamIds, loadJob, staffPageUrl, stageByCategory, upsertCandidate } from '../application-core.js';
import { escapeHtml, json, recordEvent, uniqueStrings } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import { type ParsedResume, parseResume, RESUME_MIMES } from '../intel/resume-parser.js';
import { canonicalSkill } from '../intel/skills.js';
import type { alertBody, applyBody, interviewResponseBody, profileBody } from '../schemas.js';
import type { CareersService } from './careers.service.js';

export const PROFILE_SELECT = `
  SELECT a.id, a.email, a.first_name AS "firstName", a.last_name AS "lastName", a.email_verified_at IS NOT NULL AS "emailVerified",
         p.headline, p.summary, p.phone, p.photo_url AS "photoUrl", p.location, p.total_experience_years::float AS "totalExperienceYears",
         p.current_company AS "currentCompany", p.current_designation AS "currentDesignation", p.employment_history AS "employmentHistory",
         p.education, p.skills, p.soft_skills AS "softSkills", p.certifications, p.projects, p.portfolio_url AS "portfolioUrl",
         p.linkedin_url AS "linkedinUrl", p.github_url AS "githubUrl", p.website_url AS "websiteUrl", p.preferred_locations AS "preferredLocations",
         p.expected_salary::float AS "expectedSalary", p.salary_currency AS "salaryCurrency", p.notice_period_days AS "noticePeriodDays",
         p.employment_preferences AS "employmentPreferences", p.notification_prefs AS "notificationPrefs", p.open_to_work AS "openToWork",
         p.updated_at AS "updatedAt"
    FROM ats_candidate_accounts a LEFT JOIN ats_candidate_profiles p ON p.account_id = a.id`;

type Profile = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  emailVerified: boolean;
  headline: string | null;
  summary: string | null;
  phone: string | null;
  photoUrl: string | null;
  location: string | null;
  totalExperienceYears: number | null;
  currentCompany: string | null;
  currentDesignation: string | null;
  employmentHistory: unknown[];
  education: { degree?: string | null }[];
  skills: string[];
  softSkills: string[];
  certifications: unknown[];
  projects: unknown[];
  portfolioUrl: string | null;
  linkedinUrl: string | null;
  githubUrl: string | null;
  websiteUrl: string | null;
  preferredLocations: string[];
  expectedSalary: number | null;
  salaryCurrency: string | null;
  noticePeriodDays: number | null;
  employmentPreferences: Record<string, unknown>;
  notificationPrefs: { email?: boolean; inApp?: boolean; jobAlerts?: boolean; sms?: boolean };
  openToWork: boolean;
};

/** Weighted profile completeness with concrete next steps. */
function completeness(profile: Profile, resumeCount: number) {
  const checks: [string, boolean, number][] = [
    ['Add a professional headline', Boolean(profile.headline), 10],
    ['Write a short summary', Boolean(profile.summary && profile.summary.length > 40), 10],
    ['Add your phone number', Boolean(profile.phone), 5],
    ['Add your location', Boolean(profile.location), 5],
    ['Upload a resume', resumeCount > 0, 20],
    ['Add at least 5 skills', (profile.skills ?? []).length >= 5, 15],
    ['Add your work experience', (profile.employmentHistory ?? []).length > 0, 15],
    ['Add your education', (profile.education ?? []).length > 0, 10],
    ['Add a LinkedIn, GitHub or portfolio link', Boolean(profile.linkedinUrl || profile.githubUrl || profile.portfolioUrl || profile.websiteUrl), 5],
    ['Add a profile photo', Boolean(profile.photoUrl), 5],
  ];
  const score = checks.reduce((sum, [, done, weight]) => sum + (done ? weight : 0), 0);
  return { score, missing: checks.filter(([, done]) => !done).map(([label]) => label) };
}

const CANDIDATE_EVENT_TYPES = ['applied', 'stage_changed', 'shortlisted', 'rejected', 'withdrawn', 'hired', 'interview_scheduled', 'interview_rescheduled', 'interview_cancelled', 'assessment_invited', 'assessment_submitted', 'offer_sent', 'offer_accepted', 'offer_declined'];

/** Runs inside the apply transaction, after the application exists (attribution, referral links, funnel counters). */
export type ApplyHook = (
  tx: SqlExecutor,
  applied: { workspaceId: string; applicationId: string; candidateId: string; jobId: string; accountId: string; email: string; body: z.infer<typeof applyBody> },
) => Promise<void>;

export class CandidatePortalService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly files: PeopleFileStore,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly careers: CareersService,
    private readonly logger: Logger,
    private readonly frontendUrl: string,
    private readonly applyHooks: readonly ApplyHook[] = [],
  ) {}

  private async loadProfile(tx: SqlExecutor, accountId: string): Promise<Profile> {
    const rows = await tx.query<Profile>(`${PROFILE_SELECT} WHERE a.id = $1 AND a.deleted_at IS NULL`, [accountId]);
    if (!rows[0]) throw new NotFoundError('Account');
    return rows[0];
  }

  // --- Profile ------------------------------------------------------------------

  async profile(accountId: string) {
    return this.sql.read(async (tx) => {
      const profile = await this.loadProfile(tx, accountId);
      const resumes = await this.resumeRows(tx, accountId);
      return { ...profile, resumes, completeness: completeness(profile, resumes.length) };
    });
  }

  async updateProfile(accountId: string, body: z.infer<typeof profileBody>) {
    return this.sql.run(async (tx) => {
      if (body.firstName !== undefined || body.lastName !== undefined) {
        await tx.query(`UPDATE ats_candidate_accounts SET first_name = COALESCE($2, first_name), last_name = COALESCE($3, last_name), updated_at = now() WHERE id = $1`, [
          accountId,
          body.firstName ?? null,
          body.lastName ?? null,
        ]);
      }
      const map: Record<string, [string, 'plain' | 'json' | 'skills']> = {
        headline: ['headline', 'plain'],
        summary: ['summary', 'plain'],
        phone: ['phone', 'plain'],
        photoUrl: ['photo_url', 'plain'],
        location: ['location', 'plain'],
        totalExperienceYears: ['total_experience_years', 'plain'],
        currentCompany: ['current_company', 'plain'],
        currentDesignation: ['current_designation', 'plain'],
        employmentHistory: ['employment_history', 'json'],
        education: ['education', 'json'],
        skills: ['skills', 'skills'],
        softSkills: ['soft_skills', 'plain'],
        certifications: ['certifications', 'json'],
        projects: ['projects', 'json'],
        portfolioUrl: ['portfolio_url', 'plain'],
        linkedinUrl: ['linkedin_url', 'plain'],
        githubUrl: ['github_url', 'plain'],
        websiteUrl: ['website_url', 'plain'],
        preferredLocations: ['preferred_locations', 'plain'],
        expectedSalary: ['expected_salary', 'plain'],
        salaryCurrency: ['salary_currency', 'plain'],
        noticePeriodDays: ['notice_period_days', 'plain'],
        employmentPreferences: ['employment_preferences', 'json'],
        notificationPrefs: ['notification_prefs', 'json'],
        openToWork: ['open_to_work', 'plain'],
      };
      await tx.query(`INSERT INTO ats_candidate_profiles (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING`, [accountId]);
      const sets: string[] = [];
      const params: unknown[] = [accountId];
      for (const [key, value] of Object.entries(body)) {
        const entry = map[key];
        if (!entry || value === undefined) continue;
        const [column, kind] = entry;
        if (kind === 'json') {
          params.push(json(value));
          sets.push(`${column} = ${column === 'notification_prefs' ? `${column} || ` : ''}$${params.length}::jsonb`);
        } else if (kind === 'skills') {
          params.push(uniqueStrings((value as string[]).map(canonicalSkill)));
          sets.push(`${column} = $${params.length}`);
        } else {
          params.push(value);
          sets.push(`${column} = $${params.length}`);
        }
      }
      if (sets.length > 0) await tx.query(`UPDATE ats_candidate_profiles SET ${sets.join(', ')}, updated_at = now() WHERE account_id = $1`, params);
      await this.syncCandidates(tx, accountId);
      return { ok: true };
    });
  }

  /** Keep employer-side candidate records in sync with the self-managed profile (facts only, never recruiter tags/notes). */
  private async syncCandidates(tx: SqlExecutor, accountId: string): Promise<void> {
    await tx.query(
      `UPDATE ats_candidates c SET
          first_name = a.first_name, last_name = a.last_name,
          phone = COALESCE(p.phone, c.phone), photo_url = COALESCE(p.photo_url, c.photo_url), headline = COALESCE(p.headline, c.headline),
          location = COALESCE(p.location, c.location), current_company = COALESCE(p.current_company, c.current_company),
          current_designation = COALESCE(p.current_designation, c.current_designation),
          total_experience_years = COALESCE(p.total_experience_years, c.total_experience_years),
          skills = CASE WHEN cardinality(p.skills) > 0 THEN p.skills ELSE c.skills END,
          education = CASE WHEN jsonb_array_length(p.education) > 0 THEN p.education ELSE c.education END,
          experience = CASE WHEN jsonb_array_length(p.employment_history) > 0 THEN p.employment_history ELSE c.experience END,
          certifications = CASE WHEN jsonb_array_length(p.certifications) > 0 THEN p.certifications ELSE c.certifications END,
          links = c.links || jsonb_strip_nulls(jsonb_build_object('linkedin', p.linkedin_url, 'github', p.github_url, 'portfolio', p.portfolio_url, 'website', p.website_url)),
          updated_at = now()
         FROM ats_candidate_accounts a JOIN ats_candidate_profiles p ON p.account_id = a.id
        WHERE a.id = $1 AND c.account_id = a.id AND c.deleted_at IS NULL`,
      [accountId],
    );
  }

  // --- Resumes --------------------------------------------------------------------

  private resumeRows(tx: SqlExecutor, accountId: string) {
    return tx.query<{ id: string; label: string; isPrimary: boolean }>(
      `SELECT id, label, file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", is_primary AS "isPrimary", version,
              parse_status AS "parseStatus", created_at AS "createdAt"
         FROM ats_resumes WHERE account_id = $1 AND candidate_id IS NULL AND deleted_at IS NULL ORDER BY is_primary DESC, created_at DESC`,
      [accountId],
    );
  }

  async resumes(accountId: string) {
    return this.sql.read((tx) => this.resumeRows(tx, accountId));
  }

  async uploadResume(accountId: string, file: Express.Multer.File | undefined, opts: { label?: string; applyToProfile: boolean; kind: 'resume' | 'document' }) {
    if (!file) throw new ValidationError({ file: 'Choose a file to upload' });
    if (opts.kind === 'resume' && !RESUME_MIMES.has(file.mimetype)) throw new ValidationError({ file: 'Upload your resume as PDF, DOCX, DOC or TXT' });
    let parsed: { text: string; parsed: ParsedResume } | null = null;
    if (opts.kind === 'resume') {
      try {
        parsed = await parseResume(file.buffer, file.mimetype);
      } catch (error) {
        this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'candidate resume parse failed');
      }
    }
    const saved = await this.files.save(accountId, file);
    return this.sql.run(async (tx) => {
      const existing = await this.resumeRows(tx, accountId);
      const isResume = opts.kind === 'resume';
      const makePrimary = isResume && !existing.some((r) => r.isPrimary);
      const id = randomUUID();
      const sameLabel = existing.filter((r) => r.label === (opts.label ?? (isResume ? 'Resume' : file.originalname)));
      await tx.query(
        `INSERT INTO ats_resumes (id, account_id, label, file_name, mime_type, size_bytes, storage_key, is_primary, version, parse_status, parsed, parsed_text)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)`,
        [
          id,
          accountId,
          opts.label ?? (isResume ? 'Resume' : saved.fileName),
          saved.fileName,
          saved.mimeType,
          saved.sizeBytes,
          saved.storageKey,
          makePrimary,
          sameLabel.length + 1,
          parsed ? 'parsed' : isResume ? 'failed' : 'pending',
          parsed ? json(parsed.parsed) : null,
          parsed?.text.slice(0, 200_000) ?? null,
        ],
      );
      if (parsed && opts.applyToProfile) await this.applyParsed(tx, accountId, parsed.parsed);
      return { id, parsed: parsed?.parsed ?? null, isPrimary: makePrimary };
    });
  }

  /** Auto-populate empty profile fields from a parsed resume; candidates review and edit afterwards. */
  private async applyParsed(tx: SqlExecutor, accountId: string, parsed: ParsedResume): Promise<void> {
    const current = parsed.experience.find((e) => e.current) ?? parsed.experience[0];
    await tx.query(`INSERT INTO ats_candidate_profiles (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING`, [accountId]);
    await tx.query(
      `UPDATE ats_candidate_profiles SET
          headline = COALESCE(headline, $2), summary = COALESCE(summary, $3), phone = COALESCE(phone, $4), location = COALESCE(location, $5),
          total_experience_years = COALESCE(total_experience_years, $6), current_company = COALESCE(current_company, $7),
          current_designation = COALESCE(current_designation, $8),
          employment_history = CASE WHEN jsonb_array_length(employment_history) = 0 THEN $9::jsonb ELSE employment_history END,
          education = CASE WHEN jsonb_array_length(education) = 0 THEN $10::jsonb ELSE education END,
          skills = (SELECT COALESCE(array_agg(DISTINCT s), '{}') FROM unnest(skills || $11::text[]) s),
          soft_skills = (SELECT COALESCE(array_agg(DISTINCT s), '{}') FROM unnest(soft_skills || $12::text[]) s),
          certifications = CASE WHEN jsonb_array_length(certifications) = 0 THEN $13::jsonb ELSE certifications END,
          linkedin_url = COALESCE(linkedin_url, $14), github_url = COALESCE(github_url, $15), portfolio_url = COALESCE(portfolio_url, $16),
          updated_at = now()
        WHERE account_id = $1`,
      [
        accountId,
        parsed.headline,
        parsed.summary,
        parsed.phone,
        parsed.location,
        parsed.totalExperienceYears,
        current?.company ?? null,
        current?.title ?? null,
        json(parsed.experience.map((e) => ({ title: e.title, company: e.company, startDate: e.startDate, endDate: e.endDate, current: e.current, description: e.description }))),
        json(parsed.education),
        parsed.skills,
        parsed.softSkills,
        json(parsed.certifications),
        parsed.links.linkedin ?? null,
        parsed.links.github ?? null,
        parsed.links.portfolio ?? null,
      ],
    );
    await this.syncCandidates(tx, accountId);
  }

  async updateResume(accountId: string, id: string, body: { label?: string; isPrimary?: boolean }) {
    return this.sql.run(async (tx) => {
      const rows = await tx.query(`SELECT id FROM ats_resumes WHERE id = $1 AND account_id = $2 AND candidate_id IS NULL AND deleted_at IS NULL`, [id, accountId]);
      if (!rows[0]) throw new NotFoundError('Resume', id);
      if (body.isPrimary) {
        await tx.query(`UPDATE ats_resumes SET is_primary = (id = $2) WHERE account_id = $1 AND candidate_id IS NULL AND deleted_at IS NULL`, [accountId, id]);
      }
      if (body.label) await tx.query(`UPDATE ats_resumes SET label = $2 WHERE id = $1`, [id, body.label.slice(0, 120)]);
      return { ok: true };
    });
  }

  async deleteResume(accountId: string, id: string) {
    return this.sql.run(async (tx) => {
      const inUse = await tx.query(`SELECT 1 FROM ats_applications WHERE resume_id = $1 AND status = 'active' LIMIT 1`, [id]);
      const rows = await tx.query<{ isPrimary: boolean }>(
        `UPDATE ats_resumes SET deleted_at = now(), is_primary = false WHERE id = $1 AND account_id = $2 AND candidate_id IS NULL AND deleted_at IS NULL RETURNING (is_primary) AS "isPrimary"`,
        [id, accountId],
      );
      if (!rows[0]) throw new NotFoundError('Resume', id);
      await tx.query(
        `UPDATE ats_resumes SET is_primary = true WHERE id = (SELECT id FROM ats_resumes WHERE account_id = $1 AND candidate_id IS NULL AND deleted_at IS NULL
           AND parse_status <> 'pending' ORDER BY created_at DESC LIMIT 1) AND NOT EXISTS (SELECT 1 FROM ats_resumes WHERE account_id = $1 AND is_primary AND deleted_at IS NULL)`,
        [accountId],
      );
      return { ok: true, usedByActiveApplications: Boolean(inUse[0]) };
    });
  }

  async openResume(accountId: string, id: string) {
    const rows = await this.sql.read((tx) =>
      tx.query<{ storageKey: string; mimeType: string; fileName: string }>(
        `SELECT storage_key AS "storageKey", mime_type AS "mimeType", file_name AS "fileName" FROM ats_resumes WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL`,
        [id, accountId],
      ),
    );
    if (!rows[0]) throw new NotFoundError('Resume', id);
    const stream = await this.files.open(rows[0].storageKey, rows[0].mimeType);
    if (!stream) throw new NotFoundError('Resume file', id);
    return { ...stream, fileName: rows[0].fileName };
  }

  // --- Apply ------------------------------------------------------------------------

  async apply(accountId: string, jobId: string, body: z.infer<typeof applyBody>) {
    return this.sql.run(async (tx) => {
      const [jobRow] = await tx.query<{ workspaceId: string; visibility: string }>(
        `SELECT j.workspace_id AS "workspaceId", j.visibility FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id
          WHERE j.id = $1 AND j.deleted_at IS NULL AND j.status = 'published' AND (j.closes_at IS NULL OR j.closes_at > now()) AND cp.careers_enabled`,
        [jobId],
      );
      if (!jobRow || jobRow.visibility === 'internal') throw new NotFoundError('Job', jobId);
      const job = await loadJob(tx, jobRow.workspaceId, jobId);
      const profile = await this.loadProfile(tx, accountId);

      const fieldErrors: Record<string, string> = {};
      for (const question of job.questions ?? []) {
        if (!question.required) continue;
        const answer = body.answers.find((a) => a.questionId === question.id)?.value;
        if (answer === undefined || answer === '' || (Array.isArray(answer) && answer.length === 0)) fieldErrors[`answers.${question.id}`] = 'This question is required';
      }
      const resumes = await this.resumeRows(tx, accountId);
      const resumeId = body.resumeId ?? resumes.find((r) => r.isPrimary)?.id ?? null;
      if (resumeId && !resumes.some((r) => r.id === resumeId)) fieldErrors.resumeId = 'Pick one of your uploaded resumes';
      const settings = (job.settings ?? {}) as { requireResume?: boolean; requireCoverLetter?: boolean };
      if (!resumeId && settings.requireResume !== false) fieldErrors.resumeId = 'Upload a resume to apply';
      if (settings.requireCoverLetter && !body.coverLetter) fieldErrors.coverLetter = 'A cover letter is required for this role';
      const documents = body.documentIds.length
        ? await tx.query<{ id: string; fileName: string; label: string }>(
            `SELECT id, file_name AS "fileName", label FROM ats_resumes WHERE id = ANY($1::uuid[]) AND account_id = $2 AND deleted_at IS NULL`,
            [body.documentIds, accountId],
          )
        : [];
      if (documents.length !== body.documentIds.length) fieldErrors.documentIds = 'One of the attached documents was not found';
      if (Object.keys(fieldErrors).length > 0) throw new ValidationError(fieldErrors);

      const { id: candidateId } = await upsertCandidate(
        tx,
        job.workspaceId,
        {
          firstName: profile.firstName,
          lastName: profile.lastName,
          email: profile.email,
          phone: profile.phone,
          photoUrl: profile.photoUrl,
          headline: profile.headline,
          currentCompany: profile.currentCompany,
          currentDesignation: profile.currentDesignation,
          location: profile.location,
          totalExperienceYears: profile.totalExperienceYears,
          skills: profile.skills,
          education: profile.education,
          experience: profile.employmentHistory,
          certifications: profile.certifications,
          links: Object.fromEntries(
            Object.entries({ linkedin: profile.linkedinUrl, github: profile.githubUrl, portfolio: profile.portfolioUrl, website: profile.websiteUrl }).filter(([, v]) => Boolean(v)),
          ) as Record<string, string>,
          source: body.source ?? 'careers_site',
        },
        { accountId },
      );
      const { employmentPreferences: _ep, notificationPrefs: _np, ...snapshot } = profile;
      const applicationId = await createApplication(tx, this.comms, {
        workspaceId: job.workspaceId,
        job,
        candidateId,
        accountId,
        actor: { type: 'candidate', id: accountId, name: `${profile.firstName} ${profile.lastName}`.trim() },
        source: body.source ?? 'careers_site',
        resumeId,
        coverLetter: body.coverLetter ?? null,
        answers: body.answers,
        expectedSalary: body.expectedSalary ?? profile.expectedSalary,
        salaryCurrency: body.salaryCurrency ?? profile.salaryCurrency,
        noticePeriodDays: body.noticePeriodDays ?? profile.noticePeriodDays,
        documents,
        profileSnapshot: snapshot as Record<string, unknown>,
      });
      for (const hook of this.applyHooks) {
        await hook(tx, { workspaceId: job.workspaceId, applicationId, candidateId, jobId: job.id, accountId, email: profile.email, body });
      }
      for (const userId of await hiringTeamIds(tx, job.id)) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId: job.workspaceId,
          title: `New applicant for ${job.title}`,
          body: `${profile.firstName} ${profile.lastName}`.trim(),
          kind: 'recruit.application',
          actionUrl: staffPageUrl(job.organizationId, job.workspaceId, `candidates/${candidateId}?application=${applicationId}`),
        });
      }
      return { id: applicationId };
    });
  }

  // --- Applications ---------------------------------------------------------------------

  async applications(accountId: string) {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<{ category: string; status: string } & Record<string, unknown>>(
        `SELECT a.id, a.status, a.applied_at AS "appliedAt", a.stage_changed_at AS "updatedAt", s.category,
                j.id AS "jobId", j.title AS "jobTitle", j.slug AS "jobSlug", j.locations, j.work_arrangement AS "workArrangement",
                j.employment_type AS "employmentType", j.status AS "jobStatus",
                json_build_object('name', cp.name, 'slug', cp.slug, 'logoUrl', cp.logo_url) AS company,
                (SELECT count(*)::int FROM ats_interviews i WHERE i.application_id = a.id AND i.status = 'scheduled' AND i.starts_at > now()) AS "upcomingInterviews",
                (SELECT count(*)::int FROM ats_assessment_invites v WHERE v.application_id = a.id AND v.status IN ('invited','started')) AS "pendingAssessments",
                (SELECT count(*)::int FROM ats_offers o WHERE o.application_id = a.id AND o.status = 'sent') AS "pendingOffers"
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_pipeline_stages s ON s.id = a.stage_id
           JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
          WHERE a.account_id = $1 ORDER BY a.applied_at DESC`,
        [accountId],
      );
      return rows.map(({ category, ...row }) => ({ ...row, statusLabel: candidateFacingStatus(category, row.status) }));
    });
  }

  private async ownApplication(tx: SqlExecutor, accountId: string, id: string) {
    const rows = await tx.query<{ id: string; workspaceId: string; jobId: string; candidateId: string; status: string; stageId: string; category: string }>(
      `SELECT a.id, a.workspace_id AS "workspaceId", a.job_id AS "jobId", a.candidate_id AS "candidateId", a.status, a.stage_id AS "stageId", s.category
         FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.id = $1 AND a.account_id = $2`,
      [id, accountId],
    );
    if (!rows[0]) throw new NotFoundError('Application', id);
    return rows[0];
  }

  async application(accountId: string, id: string) {
    return this.sql.read(async (tx) => {
      const app = await this.ownApplication(tx, accountId, id);
      const [row] = await tx.query(
        `SELECT a.id, a.status, a.applied_at AS "appliedAt", a.cover_letter AS "coverLetter", a.answers, a.expected_salary::float AS "expectedSalary",
                a.salary_currency AS "salaryCurrency", a.notice_period_days AS "noticePeriodDays", a.documents, a.resume_id AS "resumeId",
                r.file_name AS "resumeFileName", j.id AS "jobId", j.title AS "jobTitle", j.slug AS "jobSlug", j.questions AS "jobQuestions",
                j.locations, j.work_arrangement AS "workArrangement", j.employment_type AS "employmentType",
                json_build_object('name', cp.name, 'slug', cp.slug, 'logoUrl', cp.logo_url, 'website', cp.website) AS company
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
           LEFT JOIN ats_resumes r ON r.id = a.resume_id
          WHERE a.id = $1`,
        [id],
      );
      const events = await tx.query<{ type: string; toCategory: string | null; createdAt: string; data: Record<string, unknown> }>(
        `SELECT e.type, ts.category AS "toCategory", e.created_at AS "createdAt", e.data
           FROM ats_application_events e LEFT JOIN ats_pipeline_stages ts ON ts.id = e.to_stage_id
          WHERE e.application_id = $1 AND e.type = ANY($2::text[]) ORDER BY e.created_at`,
        [id, CANDIDATE_EVENT_TYPES],
      );
      const timeline: { label: string; at: string }[] = [];
      for (const event of events) {
        let label: string;
        if (event.type === 'applied') label = 'Application submitted';
        else if (event.type.startsWith('interview_')) label = event.type === 'interview_scheduled' ? 'Interview scheduled' : event.type === 'interview_rescheduled' ? 'Interview rescheduled' : 'Interview cancelled';
        else if (event.type.startsWith('assessment_')) label = event.type === 'assessment_invited' ? 'Assessment received' : 'Assessment submitted';
        else if (event.type.startsWith('offer_')) label = event.type === 'offer_sent' ? 'Offer received' : event.type === 'offer_accepted' ? 'Offer accepted' : 'Offer declined';
        else label = candidateFacingStatus(event.toCategory ?? 'review', event.type === 'rejected' ? 'rejected' : event.type === 'withdrawn' ? 'withdrawn' : event.type === 'hired' ? 'hired' : 'active');
        if (timeline[timeline.length - 1]?.label !== label) timeline.push({ label, at: event.createdAt });
      }
      const interviews = await tx.query(
        `SELECT i.id, i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone, i.location,
                i.instructions, i.candidate_response AS "candidateResponse", i.allow_reschedule AS "allowReschedule",
                i.coding_enabled AS "codingEnabled", i.recording_enabled AS "recordingEnabled", i.room_status AS "roomStatus",
                (SELECT json_agg(trim(concat_ws(' ', u.first_name, u.last_name))) FROM ats_interview_participants p JOIN core_users u ON u.id = p.user_id
                  WHERE p.interview_id = i.id AND p.role IN ('lead','interviewer')) AS interviewers
           FROM ats_interviews i WHERE i.application_id = $1 AND i.status <> 'pending_schedule' ORDER BY i.starts_at`,
        [id],
      );
      const scheduling = await tx.query(
        `SELECT id, title, duration_minutes AS "durationMinutes", expires_at AS "expiresAt" FROM ats_scheduling_links
          WHERE application_id = $1 AND used_at IS NULL AND expires_at > now()`,
        [id],
      );
      const assessments = await tx.query(
        `SELECT v.id, s.name, s.duration_minutes AS "durationMinutes", v.status, v.expires_at AS "expiresAt", v.submitted_at AS "submittedAt"
           FROM ats_assessment_invites v JOIN ats_assessments s ON s.id = v.assessment_id WHERE v.application_id = $1 ORDER BY v.created_at DESC`,
        [id],
      );
      const offers = await tx.query(
        `SELECT id, version, status, job_title AS "jobTitle", expires_at AS "expiresAt", sent_at AS "sentAt", responded_at AS "respondedAt"
           FROM ats_offers WHERE application_id = $1 AND status IN ('sent','accepted','declined','expired') ORDER BY version DESC`,
        [id],
      );
      return {
        ...(row as Record<string, unknown>),
        statusLabel: candidateFacingStatus(app.category, app.status),
        canWithdraw: app.status === 'active',
        timeline,
        interviews,
        scheduling,
        assessments,
        offers,
      };
    });
  }

  async withdraw(accountId: string, id: string, reason?: string | null) {
    return this.sql.run(async (tx) => {
      const app = await this.ownApplication(tx, accountId, id);
      if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'This application is no longer active');
      const stage = await stageByCategory(tx, app.workspaceId, app.jobId, 'withdrawn');
      await tx.query(
        `UPDATE ats_applications SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = 'candidate', stage_id = COALESCE($2, stage_id), stage_changed_at = now(), updated_at = now() WHERE id = $1`,
        [id, stage?.id ?? null],
      );
      await tx.query(`UPDATE ats_interviews SET status = 'cancelled', cancel_reason = 'Candidate withdrew', updated_at = now() WHERE application_id = $1 AND status IN ('scheduled','pending_schedule')`, [id]);
      await tx.query(`UPDATE ats_assessment_invites SET status = 'cancelled', updated_at = now() WHERE application_id = $1 AND status IN ('invited','started')`, [id]);
      await recordEvent(tx, {
        workspaceId: app.workspaceId,
        applicationId: id,
        candidateId: app.candidateId,
        actor: { type: 'candidate', id: accountId },
        type: 'withdrawn',
        fromStageId: app.stageId,
        toStageId: stage?.id ?? null,
        data: { reason: reason ?? null },
      });
      const job = await loadJob(tx, app.workspaceId, app.jobId);
      for (const userId of await hiringTeamIds(tx, app.jobId)) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId: app.workspaceId,
          title: `A candidate withdrew from ${job.title}`,
          body: reason ?? undefined,
          kind: 'recruit.withdrawn',
          actionUrl: staffPageUrl(job.organizationId, app.workspaceId, `candidates/${app.candidateId}?application=${id}`),
        });
      }
      return { ok: true };
    });
  }

  // --- Interviews (candidate side) -----------------------------------------------------

  async interviews(accountId: string) {
    return this.sql.read((tx) =>
      tx.query(
        `SELECT i.id, i.application_id AS "applicationId", i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt",
                i.timezone, i.location, i.candidate_response AS "candidateResponse", i.allow_reschedule AS "allowReschedule",
                i.room_status AS "roomStatus", j.title AS "jobTitle", json_build_object('name', cp.name, 'logoUrl', cp.logo_url) AS company
           FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_company_profiles cp ON cp.workspace_id = i.workspace_id
          WHERE a.account_id = $1 AND i.status IN ('scheduled','in_progress','completed')
          ORDER BY (i.starts_at < now() - interval '2 hours'), i.starts_at`,
        [accountId],
      ),
    );
  }

  async respondInterview(accountId: string, interviewId: string, body: z.infer<typeof interviewResponseBody>) {
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; workspaceId: string; applicationId: string; candidateId: string; jobId: string; title: string; status: string; allowReschedule: boolean; organizerId: string; startsAt: string | null }>(
        `SELECT i.id, i.workspace_id AS "workspaceId", i.application_id AS "applicationId", i.candidate_id AS "candidateId", i.job_id AS "jobId",
                i.title, i.status, i.allow_reschedule AS "allowReschedule", i.organizer_id AS "organizerId", i.starts_at AS "startsAt"
           FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id WHERE i.id = $1 AND a.account_id = $2`,
        [interviewId, accountId],
      );
      const interview = rows[0];
      if (!interview) throw new NotFoundError('Interview', interviewId);
      if (interview.status !== 'scheduled') throw new ConflictError('INTERVIEW_NOT_SCHEDULED', 'This interview can no longer be changed');
      if (body.response === 'reschedule_requested' && !interview.allowReschedule) {
        throw new AuthorizationError('RESCHEDULE_DISABLED', 'Rescheduling is not available for this interview. Please contact the recruiter.');
      }
      await tx.query(`UPDATE ats_interviews SET candidate_response = $2, updated_at = now() WHERE id = $1`, [interviewId, body.response]);
      await recordEvent(tx, {
        workspaceId: interview.workspaceId,
        applicationId: interview.applicationId,
        candidateId: interview.candidateId,
        actor: { type: 'candidate', id: accountId },
        type: `interview_${body.response}`,
        data: { interviewId, note: body.note ?? null },
      });
      const job = await loadJob(tx, interview.workspaceId, interview.jobId);
      const participants = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM ats_interview_participants WHERE interview_id = $1`, [interviewId]);
      const label = body.response === 'accepted' ? 'accepted' : body.response === 'declined' ? 'declined' : 'asked to reschedule';
      for (const userId of uniqueStrings([interview.organizerId, ...participants.map((p) => p.userId)])) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId: interview.workspaceId,
          title: `Candidate ${label}: ${interview.title}`,
          body: body.note ?? undefined,
          kind: 'recruit.interview_response',
          actionUrl: staffPageUrl(job.organizationId, interview.workspaceId, `interviews?interview=${interviewId}`),
        });
      }
      return { ok: true };
    });
  }

  // --- Saved jobs & alerts ---------------------------------------------------------------

  async saved(accountId: string) {
    return this.sql.read(async (tx) => {
      const ids = await tx.query<{ jobId: string; savedAt: string }>(
        `SELECT job_id AS "jobId", created_at AS "savedAt" FROM ats_saved_jobs WHERE account_id = $1 ORDER BY created_at DESC`,
        [accountId],
      );
      const jobs = await tx.query<{ id: string; title: string; status: string; closesAt: string | null; company: unknown; slug: string; locations: string[] }>(
        `SELECT j.id, j.title, j.slug, j.status, j.closes_at AS "closesAt", j.locations, j.work_arrangement AS "workArrangement",
                j.employment_type AS "employmentType", json_build_object('name', cp.name, 'slug', cp.slug, 'logoUrl', cp.logo_url) AS company,
                EXISTS (SELECT 1 FROM ats_applications a WHERE a.account_id = $1 AND a.job_id = j.id AND a.status <> 'withdrawn') AS applied
           FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id WHERE j.id = ANY($2::uuid[])`,
        [accountId, ids.map((i) => i.jobId)],
      );
      return ids
        .map((i) => {
          const job = jobs.find((j) => j.id === i.jobId);
          if (!job) return null;
          const open = job.status === 'published' && (!job.closesAt || new Date(job.closesAt) > new Date());
          return { ...job, savedAt: i.savedAt, open };
        })
        .filter(Boolean);
    });
  }

  async save(accountId: string, jobId: string) {
    return this.sql.run(async (tx) => {
      const job = await tx.query(`SELECT 1 FROM ats_jobs WHERE id = $1 AND deleted_at IS NULL AND visibility <> 'internal'`, [jobId]);
      if (!job[0]) throw new NotFoundError('Job', jobId);
      await tx.query(`INSERT INTO ats_saved_jobs (account_id, job_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [accountId, jobId]);
      return { ok: true };
    });
  }

  async unsave(accountId: string, jobId: string) {
    await this.sql.run((tx) => tx.query(`DELETE FROM ats_saved_jobs WHERE account_id = $1 AND job_id = $2`, [accountId, jobId]));
    return { ok: true };
  }

  async alerts(accountId: string) {
    return this.sql.read((tx) =>
      tx.query(
        `SELECT id, name, criteria, frequency, is_active AS "isActive", last_sent_at AS "lastSentAt", created_at AS "createdAt"
           FROM ats_job_alerts WHERE account_id = $1 ORDER BY created_at DESC`,
        [accountId],
      ),
    );
  }

  async createAlert(accountId: string, body: z.infer<typeof alertBody>) {
    return this.sql.run(async (tx) => {
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_job_alerts WHERE account_id = $1`, [accountId]);
      if ((count?.n ?? 0) >= 20) throw new ConflictError('ALERT_LIMIT', 'You can have up to 20 job alerts');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_job_alerts (id, account_id, name, criteria, frequency, is_active, last_sent_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6, now())`,
        [id, accountId, body.name, json(body.criteria), body.frequency, body.isActive],
      );
      return { id };
    });
  }

  async updateAlert(accountId: string, id: string, body: Partial<z.infer<typeof alertBody>>) {
    return this.sql.run(async (tx) => {
      const rows = await tx.query(
        `UPDATE ats_job_alerts SET name = COALESCE($3, name), criteria = COALESCE($4::jsonb, criteria), frequency = COALESCE($5, frequency),
                is_active = COALESCE($6, is_active) WHERE id = $1 AND account_id = $2 RETURNING id`,
        [id, accountId, body.name ?? null, body.criteria ? json(body.criteria) : null, body.frequency ?? null, body.isActive ?? null],
      );
      if (!rows[0]) throw new NotFoundError('Alert', id);
      return { ok: true };
    });
  }

  async deleteAlert(accountId: string, id: string) {
    await this.sql.run((tx) => tx.query(`DELETE FROM ats_job_alerts WHERE id = $1 AND account_id = $2`, [id, accountId]));
    return { ok: true };
  }

  /** Sends due job-alert digests (instant ≈ every run, daily, weekly). */
  async alertsTick(): Promise<{ sent: number }> {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; accountId: string; name: string; criteria: Record<string, unknown>; lastSentAt: string | null; email: string; firstName: string; prefs: { jobAlerts?: boolean } | null }>(
        `SELECT al.id, al.account_id AS "accountId", al.name, al.criteria, al.last_sent_at AS "lastSentAt", a.email, a.first_name AS "firstName",
                p.notification_prefs AS prefs
           FROM ats_job_alerts al JOIN ats_candidate_accounts a ON a.id = al.account_id AND a.deleted_at IS NULL
           LEFT JOIN ats_candidate_profiles p ON p.account_id = a.id
          WHERE al.is_active AND (al.last_sent_at IS NULL
                 OR (al.frequency = 'instant' AND al.last_sent_at < now() - interval '15 minutes')
                 OR (al.frequency = 'daily' AND al.last_sent_at < now() - interval '1 day')
                 OR (al.frequency = 'weekly' AND al.last_sent_at < now() - interval '7 days'))
          LIMIT 200`,
      ),
    );
    let sent = 0;
    for (const alert of due) {
      await this.sql.run(async (tx) => {
        const since = alert.lastSentAt ? new Date(alert.lastSentAt) : new Date(Date.now() - 86_400_000);
        const jobs = await this.careers.matchingSince(tx, alert.criteria, since, 10);
        await tx.query(`UPDATE ats_job_alerts SET last_sent_at = now() WHERE id = $1`, [alert.id]);
        if (jobs.length === 0 || alert.prefs?.jobAlerts === false) return;
        const lines = jobs.map((j) => `• ${j.title} — ${j.company.name}${j.locations.length ? ` (${j.locations.join(', ')})` : ''}\n  ${this.frontendUrl}/careers/jobs/${j.id}`);
        const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;color:#111"><p>Hi ${escapeHtml(alert.firstName)},</p>
          <p>${jobs.length} new job${jobs.length === 1 ? '' : 's'} match your alert <b>${escapeHtml(alert.name)}</b>:</p><ul>${jobs
            .map((j) => `<li><a href="${this.frontendUrl}/careers/jobs/${j.id}">${escapeHtml(j.title)}</a> — ${escapeHtml(j.company.name)}</li>`)
            .join('')}</ul><p style="color:#666;font-size:12px">Manage alerts at ${this.frontendUrl}/careers/me/alerts</p></div>`;
        await this.comms.notifyCandidate(tx, alert.accountId, { workspaceId: null, kind: 'job_alert', title: `${jobs.length} new jobs for "${alert.name}"`, actionUrl: `/careers/jobs?alert=${alert.id}` });
        await this.comms.outbox.enqueue(tx, {
          to: alert.email,
          subject: `${jobs.length} new jobs for "${alert.name}"`,
          text: `Hi ${alert.firstName},\n\n${lines.join('\n')}`,
          html,
          category: 'job_alert',
          maxAttempts: 3,
        });
        sent += 1;
      });
    }
    return { sent };
  }

  // --- Notifications & dashboard ----------------------------------------------------------

  async notifications(accountId: string, unreadOnly: boolean) {
    return this.sql.read(async (tx) => {
      const items = await tx.query(
        `SELECT n.id, n.kind, n.title, n.body, n.action_url AS "actionUrl", n.read_at AS "readAt", n.created_at AS "createdAt", cp.name AS company
           FROM ats_candidate_notifications n LEFT JOIN ats_company_profiles cp ON cp.workspace_id = n.workspace_id
          WHERE n.account_id = $1 AND ($2 = false OR n.read_at IS NULL) ORDER BY n.created_at DESC LIMIT 100`,
        [accountId, unreadOnly],
      );
      const [unread] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_candidate_notifications WHERE account_id = $1 AND read_at IS NULL`, [accountId]);
      return { items, unread: unread?.n ?? 0 };
    });
  }

  async markRead(accountId: string, ids: string[] | 'all') {
    await this.sql.run((tx) =>
      ids === 'all'
        ? tx.query(`UPDATE ats_candidate_notifications SET read_at = now() WHERE account_id = $1 AND read_at IS NULL`, [accountId])
        : tx.query(`UPDATE ats_candidate_notifications SET read_at = now() WHERE account_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL`, [accountId, ids]),
    );
    return { ok: true };
  }

  async dashboard(accountId: string) {
    const [summary, recommended] = await Promise.all([
      this.sql.read(async (tx) => {
        const profile = await this.loadProfile(tx, accountId);
        const resumes = await this.resumeRows(tx, accountId);
        const [counts] = await tx.query<Record<string, number>>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE a.status = 'active')::int AS active,
                  count(*) FILTER (WHERE s.category IN ('interview','final'))::int AS interviewing,
                  count(*) FILTER (WHERE s.category = 'offer' OR a.status = 'hired')::int AS offers,
                  count(*) FILTER (WHERE a.status = 'rejected')::int AS "notSelected",
                  (SELECT count(*)::int FROM ats_saved_jobs WHERE account_id = $1) AS saved
             FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.account_id = $1`,
          [accountId],
        );
        const upcoming = await tx.query(
          `SELECT i.id, i.title, i.format, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone, i.candidate_response AS "candidateResponse",
                  j.title AS "jobTitle", cp.name AS company
             FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id JOIN ats_jobs j ON j.id = i.job_id
             JOIN ats_company_profiles cp ON cp.workspace_id = i.workspace_id
            WHERE a.account_id = $1 AND i.status = 'scheduled' AND i.ends_at > now() ORDER BY i.starts_at LIMIT 5`,
          [accountId],
        );
        const tasks = await tx.query(
          `SELECT 'assessment' AS kind, v.id, s.name AS title, v.expires_at AS "dueAt", j.title AS "jobTitle", cp.name AS company
             FROM ats_assessment_invites v JOIN ats_assessments s ON s.id = v.assessment_id JOIN ats_applications a ON a.id = v.application_id
             JOIN ats_jobs j ON j.id = a.job_id JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
            WHERE a.account_id = $1 AND v.status IN ('invited','started') AND (v.expires_at IS NULL OR v.expires_at > now())
           UNION ALL
           SELECT 'offer', o.id, o.job_title, o.expires_at, j.title, cp.name
             FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id JOIN ats_jobs j ON j.id = a.job_id
             JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
            WHERE a.account_id = $1 AND o.status = 'sent'
           UNION ALL
           SELECT 'schedule', l.id, l.title, l.expires_at, j.title, cp.name
             FROM ats_scheduling_links l JOIN ats_applications a ON a.id = l.application_id JOIN ats_jobs j ON j.id = a.job_id
             JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
            WHERE a.account_id = $1 AND l.used_at IS NULL AND l.expires_at > now()
           ORDER BY 4 NULLS LAST LIMIT 10`,
          [accountId],
        );
        return { profile: { firstName: profile.firstName, emailVerified: profile.emailVerified }, counts, upcoming, tasks, completeness: completeness(profile, resumes.length) };
      }),
      this.careers.recommended(accountId, 6),
    ]);
    const recent = (await this.applications(accountId)).slice(0, 5);
    return { ...summary, recent, recommended };
  }
}
