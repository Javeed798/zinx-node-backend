import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { type ActorRef, json, recordEvent, uniqueStrings } from './common.js';
import type { RecruitComms } from './comms.service.js';
import { computeMatch, type MatchReport } from './intel/matching.js';
import { canonicalSkill } from './intel/skills.js';
import { JOB_SELECT, type JobRecord } from './jobs.service.js';

export type CandidateFields = {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string | null;
  photoUrl?: string | null;
  headline?: string | null;
  currentCompany?: string | null;
  currentDesignation?: string | null;
  location?: string | null;
  totalExperienceYears?: number | null;
  skills?: string[];
  education?: unknown[];
  experience?: unknown[];
  certifications?: unknown[];
  links?: Record<string, string>;
  source?: string;
  sourceDetail?: string | null;
  tags?: string[];
};

/** Candidate-facing status label; never exposes internal stage names. */
export function candidateFacingStatus(category: string, status: string): string {
  if (status === 'withdrawn') return 'Withdrawn';
  if (status === 'rejected') return 'Not selected';
  if (status === 'hired') return 'Hired';
  switch (category) {
    case 'applied':
      return 'Application received';
    case 'screening':
    case 'review':
      return 'Under review';
    case 'shortlisted':
      return 'Shortlisted';
    case 'assessment':
      return 'Assessment';
    case 'interview':
    case 'final':
      return 'Interviewing';
    case 'selected':
      return 'Selected';
    case 'offer':
      return 'Offer';
    case 'hired':
      return 'Hired';
    case 'rejected':
      return 'Not selected';
    case 'withdrawn':
      return 'Withdrawn';
    default:
      return 'In progress';
  }
}

/** Find-or-create the workspace candidate by email; merges in newly known facts without overwriting edits. */
export async function upsertCandidate(
  tx: SqlExecutor,
  workspaceId: string,
  fields: CandidateFields,
  opts: { accountId?: string | null; createdBy?: string | null },
): Promise<{ id: string; created: boolean }> {
  const existing = await tx.query<{ id: string; accountId: string | null }>(
    `SELECT id, account_id AS "accountId" FROM ats_candidates
      WHERE workspace_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL AND merged_into_id IS NULL LIMIT 1`,
    [workspaceId, fields.email],
  );
  const skills = uniqueStrings((fields.skills ?? []).map(canonicalSkill));
  if (existing[0]) {
    await tx.query(
      `UPDATE ats_candidates SET
          account_id = COALESCE(account_id, $2),
          phone = COALESCE($3, phone),
          headline = COALESCE($4, headline),
          current_company = COALESCE($5, current_company),
          current_designation = COALESCE($6, current_designation),
          location = COALESCE($7, location),
          total_experience_years = COALESCE($8, total_experience_years),
          skills = CASE WHEN cardinality($9::text[]) > 0 THEN (SELECT array_agg(DISTINCT s) FROM unnest(skills || $9::text[]) s) ELSE skills END,
          education = CASE WHEN jsonb_array_length($10::jsonb) > 0 THEN $10::jsonb ELSE education END,
          experience = CASE WHEN jsonb_array_length($11::jsonb) > 0 THEN $11::jsonb ELSE experience END,
          links = links || $12::jsonb,
          photo_url = COALESCE($13, photo_url),
          certifications = CASE WHEN jsonb_array_length($14::jsonb) > 0 THEN $14::jsonb ELSE certifications END,
          updated_at = now()
        WHERE id = $1`,
      [
        existing[0].id,
        opts.accountId ?? null,
        fields.phone ?? null,
        fields.headline ?? null,
        fields.currentCompany ?? null,
        fields.currentDesignation ?? null,
        fields.location ?? null,
        fields.totalExperienceYears ?? null,
        skills,
        json(fields.education ?? []),
        json(fields.experience ?? []),
        json(fields.links ?? {}),
        fields.photoUrl ?? null,
        json(fields.certifications ?? []),
      ],
    );
    return { id: existing[0].id, created: false };
  }
  const id = randomUUID();
  await tx.query(
    `INSERT INTO ats_candidates (id, workspace_id, account_id, first_name, last_name, email, phone, photo_url, headline, current_company,
        current_designation, location, total_experience_years, skills, education, experience, certifications, links, source, source_detail,
        tags, consent_at, created_by)
     VALUES ($1,$2,$3,$4,$5,lower($6),$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19,$20,$21,now(),$22)`,
    [
      id,
      workspaceId,
      opts.accountId ?? null,
      fields.firstName,
      fields.lastName,
      fields.email,
      fields.phone ?? null,
      fields.photoUrl ?? null,
      fields.headline ?? null,
      fields.currentCompany ?? null,
      fields.currentDesignation ?? null,
      fields.location ?? null,
      fields.totalExperienceYears ?? null,
      skills,
      json(fields.education ?? []),
      json(fields.experience ?? []),
      json(fields.certifications ?? []),
      json(fields.links ?? {}),
      fields.source ?? 'careers_site',
      fields.sourceDetail ?? null,
      uniqueStrings(fields.tags ?? []),
      opts.createdBy ?? null,
    ],
  );
  return { id, created: true };
}

export async function loadJob(tx: SqlExecutor, workspaceId: string, jobId: string): Promise<JobRecord> {
  const rows = await tx.query<JobRecord>(`${JOB_SELECT} WHERE j.workspace_id = $1 AND j.id = $2 AND j.deleted_at IS NULL`, [workspaceId, jobId]);
  if (!rows[0]) throw new NotFoundError('Job', jobId);
  return rows[0];
}

export async function matchFor(tx: SqlExecutor, job: JobRecord, candidateId: string, extra: { expectedSalary?: number | null; currency?: string | null; resumeText?: string | null }): Promise<MatchReport> {
  const rows = await tx.query<{
    skills: string[];
    years: number | null;
    education: { degree?: string }[];
    location: string | null;
    preferred: string[] | null;
    resumeText: string | null;
  }>(
    `SELECT c.skills, c.total_experience_years::float AS years, c.education, c.location, p.preferred_locations AS preferred,
            (SELECT r.parsed_text FROM ats_resumes r WHERE r.candidate_id = c.id AND r.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 1) AS "resumeText"
       FROM ats_candidates c LEFT JOIN ats_candidate_profiles p ON p.account_id = c.account_id
      WHERE c.id = $1`,
    [candidateId],
  );
  const c = rows[0];
  return computeMatch(
    {
      requiredSkills: job.requiredSkills,
      preferredSkills: job.preferredSkills,
      experienceMin: job.experienceMin,
      experienceMax: job.experienceMax,
      educationLevel: job.educationLevel,
      locations: job.locations,
      workArrangement: job.workArrangement,
      salaryMax: job.salaryMax,
      currency: job.currency,
    },
    {
      skills: c?.skills ?? [],
      totalExperienceYears: c?.years ?? null,
      education: Array.isArray(c?.education) ? c.education : [],
      location: c?.location ?? null,
      preferredLocations: c?.preferred ?? [],
      expectedSalary: extra.expectedSalary ?? null,
      salaryCurrency: extra.currency ?? null,
      resumeText: extra.resumeText ?? c?.resumeText ?? null,
    },
  );
}

type Answer = { questionId: string; value: unknown };

/** Flags eligibility mismatches for recruiter review (never auto-rejects). */
export function evaluateKnockouts(job: JobRecord, answers: readonly Answer[]): { failed: boolean; flags: string[] } {
  const flags: string[] = [];
  for (const question of job.questions ?? []) {
    const rule = question.knockout as { equals?: unknown; min?: number; max?: number; anyOf?: string[] } | null | undefined;
    if (!rule) continue;
    const answer = answers.find((a) => a.questionId === question.id)?.value;
    if (answer === undefined || answer === null || answer === '') continue;
    if (rule.equals !== undefined && String(answer).toLowerCase() !== String(rule.equals).toLowerCase()) flags.push(question.label);
    else if (rule.min !== undefined && Number(answer) < rule.min) flags.push(question.label);
    else if (rule.max !== undefined && Number(answer) > rule.max) flags.push(question.label);
    else if (rule.anyOf && !rule.anyOf.map((v) => v.toLowerCase()).includes(String(answer).toLowerCase())) flags.push(question.label);
  }
  return { failed: flags.length > 0, flags };
}

/** Everyone who should hear about activity on a job: team members, hiring manager and the job owner. */
export async function hiringTeamIds(tx: SqlExecutor, jobId: string, roles: readonly string[] = ['recruiter', 'hiring_manager', 'coordinator']): Promise<string[]> {
  const rows = await tx.query<{ userId: string }>(
    `SELECT DISTINCT user_id AS "userId" FROM (
       SELECT t.user_id FROM ats_job_team t WHERE t.job_id = $1 AND t.role = ANY($2::text[])
       UNION SELECT j.hiring_manager_id FROM ats_jobs j WHERE j.id = $1
       UNION SELECT j.created_by FROM ats_jobs j WHERE j.id = $1) x(user_id)
      WHERE user_id IS NOT NULL`,
    [jobId, roles],
  );
  return rows.map((r) => r.userId);
}

export function staffPageUrl(organizationId: string, workspaceId: string, path: string): string {
  return `/org/${organizationId}/w/${workspaceId}/people/recruiting/${path.replace(/^\//, '')}`;
}

export async function firstStage(tx: SqlExecutor, workspaceId: string, jobId: string): Promise<{ id: string; name: string }> {
  const rows = await tx.query<{ id: string; name: string }>(
    `SELECT id, name FROM ats_pipeline_stages WHERE workspace_id = $1 AND job_id = $2 AND deleted_at IS NULL
      ORDER BY (category = 'applied') DESC, position LIMIT 1`,
    [workspaceId, jobId],
  );
  if (!rows[0]) throw new ConflictError('NO_PIPELINE', 'This job has no pipeline stages configured');
  return rows[0];
}

export async function stageByCategory(tx: SqlExecutor, workspaceId: string, jobId: string, category: string): Promise<{ id: string; name: string } | null> {
  const rows = await tx.query<{ id: string; name: string }>(
    `SELECT id, name FROM ats_pipeline_stages WHERE workspace_id = $1 AND job_id = $2 AND category = $3 AND deleted_at IS NULL ORDER BY position LIMIT 1`,
    [workspaceId, jobId, category],
  );
  return rows[0] ?? null;
}

export type CreateApplicationInput = {
  workspaceId: string;
  job: JobRecord;
  candidateId: string;
  accountId: string | null;
  actor: ActorRef;
  source: string;
  stageId?: string | null;
  resumeId?: string | null;
  coverLetter?: string | null;
  answers?: Answer[];
  expectedSalary?: number | null;
  salaryCurrency?: string | null;
  noticePeriodDays?: number | null;
  documents?: unknown[];
  profileSnapshot?: Record<string, unknown>;
  notify?: boolean;
};

export async function createApplication(tx: SqlExecutor, comms: RecruitComms, input: CreateApplicationInput): Promise<string> {
  const dup = await tx.query<{ id: string; status: string }>(
    `SELECT id, status FROM ats_applications WHERE job_id = $1 AND candidate_id = $2`,
    [input.job.id, input.candidateId],
  );
  if (dup[0] && dup[0].status !== 'withdrawn') {
    throw new ConflictError('ALREADY_APPLIED', 'This candidate has already applied to this job');
  }
  const stage = input.stageId
    ? (await tx.query<{ id: string; name: string }>(`SELECT id, name FROM ats_pipeline_stages WHERE id = $1 AND job_id = $2 AND deleted_at IS NULL`, [input.stageId, input.job.id]))[0] ??
      (await firstStage(tx, input.workspaceId, input.job.id))
    : await firstStage(tx, input.workspaceId, input.job.id);

  const resumeText = input.resumeId
    ? (await tx.query<{ text: string | null }>(`SELECT parsed_text AS text FROM ats_resumes WHERE id = $1`, [input.resumeId]))[0]?.text ?? null
    : null;
  const match = await matchFor(tx, input.job, input.candidateId, {
    expectedSalary: input.expectedSalary ?? null,
    currency: input.salaryCurrency ?? null,
    resumeText,
  });
  const knockout = evaluateKnockouts(input.job, input.answers ?? []);
  const report = { ...match, eligibilityFlags: knockout.flags };

  let id: string;
  if (dup[0]) {
    id = dup[0].id;
    await tx.query(
      `UPDATE ats_applications SET stage_id = $2, status = 'active', source = $3, resume_id = $4, profile_snapshot = $5::jsonb, answers = $6::jsonb,
              cover_letter = $7, expected_salary = $8, salary_currency = $9, notice_period_days = $10, documents = $11::jsonb,
              knockout_failed = $12, match_score = $13, match_report = $14::jsonb, applied_at = now(), stage_changed_at = now(),
              withdrawn_at = NULL, withdrawn_by = NULL, rejected_at = NULL, rejection_reason_id = NULL, rejection_note = NULL, updated_at = now()
        WHERE id = $1`,
      [
        id,
        stage.id,
        input.source,
        input.resumeId ?? null,
        json(input.profileSnapshot ?? {}),
        json(input.answers ?? []),
        input.coverLetter ?? null,
        input.expectedSalary ?? null,
        input.salaryCurrency ?? null,
        input.noticePeriodDays ?? null,
        json(input.documents ?? []),
        knockout.failed,
        match.score,
        json(report),
      ],
    );
  } else {
    id = randomUUID();
    await tx.query(
      `INSERT INTO ats_applications (id, workspace_id, job_id, candidate_id, account_id, stage_id, source, resume_id, profile_snapshot, answers,
          cover_letter, expected_salary, salary_currency, notice_period_days, documents, knockout_failed, match_score, match_report)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15::jsonb,$16,$17,$18::jsonb)`,
      [
        id,
        input.workspaceId,
        input.job.id,
        input.candidateId,
        input.accountId,
        stage.id,
        input.source,
        input.resumeId ?? null,
        json(input.profileSnapshot ?? {}),
        json(input.answers ?? []),
        input.coverLetter ?? null,
        input.expectedSalary ?? null,
        input.salaryCurrency ?? null,
        input.noticePeriodDays ?? null,
        json(input.documents ?? []),
        knockout.failed,
        match.score,
        json(report),
      ],
    );
  }

  await recordEvent(tx, {
    workspaceId: input.workspaceId,
    applicationId: id,
    candidateId: input.candidateId,
    actor: input.actor,
    type: 'applied',
    toStageId: stage.id,
    data: { jobTitle: input.job.title, source: input.source, matchScore: match.score, eligibilityFlags: knockout.flags },
  });
  await recordEvent(tx, {
    workspaceId: input.workspaceId,
    applicationId: id,
    candidateId: input.candidateId,
    actor: { type: 'system', id: null, name: 'Candidate intelligence' },
    type: 'ai_match',
    data: { score: match.score, band: match.band, summary: match.summary },
  });

  if (input.notify !== false) {
    await comms.send(tx, {
      workspaceId: input.workspaceId,
      category: 'application_received',
      applicationId: id,
      inApp: { title: `Application received: ${input.job.title}`, actionUrl: `/careers/me/applications/${id}`, kind: 'application' },
    });
  }
  return id;
}
