import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, hashToken, json, RECRUIT_SLUGS, randomToken } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess } from '../recruit-access.js';
import { loadPrograms } from './program-settings.js';
import type { surveyAnswerBody, surveyBody } from './programs.schemas.js';

export type SurveyTrigger = 'application_submitted' | 'interview_completed' | 'rejected' | 'offer_decided' | 'hired';
export type SurveyQuestion = { id: string; type: 'nps' | 'rating' | 'choice' | 'text'; label: string; options?: string[]; required?: boolean };

const RESPONSE_DAYS = 14;
/** One survey per person per week, whatever triggers fire. */
const FATIGUE_DAYS = 7;
/** Triggers older than this are never surveyed (also caps the backlog when a survey is switched on). */
const LOOKBACK_DAYS = 30;

/**
 * What is due for a survey: $1 survey id, $2 workspace, $3 delay hours, $4 earliest moment
 * (survey creation), each row the subject (application / interview / offer) and its application.
 */
const DUE: Record<SurveyTrigger, string> = {
  application_submitted: `
    SELECT a.id AS "subjectId", a.id AS "applicationId", a.candidate_id AS "candidateId", a.job_id AS "jobId", s.category AS "stageCategory", a.recruiter_id AS "recruiterId"
      FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id
     WHERE a.workspace_id = $2 AND a.applied_at >= $4 AND a.applied_at <= now() - make_interval(hours => $3::int)`,
  interview_completed: `
    SELECT i.id AS "subjectId", i.application_id AS "applicationId", a.candidate_id AS "candidateId", a.job_id AS "jobId", 'interview' AS "stageCategory", a.recruiter_id AS "recruiterId"
      FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
     WHERE i.workspace_id = $2 AND i.status IN ('completed','scheduled','in_progress') AND i.ends_at >= $4 AND i.ends_at <= now() - make_interval(hours => $3::int)
       AND i.candidate_response <> 'declined'`,
  rejected: `
    SELECT a.id AS "subjectId", a.id AS "applicationId", a.candidate_id AS "candidateId", a.job_id AS "jobId", 'rejected' AS "stageCategory", a.recruiter_id AS "recruiterId"
      FROM ats_applications a
     WHERE a.workspace_id = $2 AND a.status = 'rejected' AND a.rejected_at >= $4 AND a.rejected_at <= now() - make_interval(hours => $3::int)`,
  offer_decided: `
    SELECT o.id AS "subjectId", o.application_id AS "applicationId", o.candidate_id AS "candidateId", o.job_id AS "jobId", 'offer' AS "stageCategory", a.recruiter_id AS "recruiterId"
      FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id
     WHERE o.workspace_id = $2 AND o.status IN ('accepted','declined') AND o.responded_at >= $4 AND o.responded_at <= now() - make_interval(hours => $3::int)`,
  hired: `
    SELECT a.id AS "subjectId", a.id AS "applicationId", a.candidate_id AS "candidateId", a.job_id AS "jobId", 'hired' AS "stageCategory", a.recruiter_id AS "recruiterId"
      FROM ats_applications a
     WHERE a.workspace_id = $2 AND a.status = 'hired' AND a.hired_at >= $4 AND a.hired_at <= now() - make_interval(hours => $3::int)`,
};

export const DEFAULT_QUESTIONS: SurveyQuestion[] = [
  { id: 'nps', type: 'nps', label: 'How likely are you to recommend applying here to a friend?', required: true },
  { id: 'communication', type: 'rating', label: 'How clear was our communication?' },
  { id: 'respect', type: 'rating', label: 'Did the process respect your time?' },
  { id: 'improve', type: 'text', label: 'What is one thing we could do better?' },
];

export function npsScore(scores: readonly number[]): number | null {
  if (scores.length === 0) return null;
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return Math.round(((promoters - detractors) / scores.length) * 100);
}

/**
 * Candidate experience surveys (NPS). The survey job invites candidates a delay after a pipeline
 * moment, only for moments after the survey was created, at most one survey a week per person and
 * never to people who must not be contacted. Reports suppress groups smaller than `minResponses`.
 */
export class SurveysService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly logger: Logger,
  ) {}

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const items = await tx.query(
        `SELECT s.id, s.name, s.trigger, s.delay_hours AS "delayHours", s.intro, s.questions, s.is_active AS "isActive", s.created_at AS "createdAt",
                count(i.id)::int AS sent, count(i.responded_at)::int AS responses
           FROM ats_surveys s LEFT JOIN ats_survey_invites i ON i.survey_id = s.id
          WHERE s.workspace_id = $1 GROUP BY s.id ORDER BY s.created_at`,
        [workspaceId],
      );
      return { items, canEdit: this.access.can(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE), defaultQuestions: DEFAULT_QUESTIONS };
    });
  }

  async save(actor: Actor, workspaceId: string, id: string | null, body: z.infer<typeof surveyBody>) {
    if (!body.questions.some((q) => q.type === 'nps')) throw new ValidationError({ questions: 'Include the NPS question' });
    if (new Set(body.questions.map((q) => q.id)).size !== body.questions.length) throw new ValidationError({ questions: 'Question ids must be unique' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'Only recruiting admins can change surveys');
      const surveyId = id ?? randomUUID();
      if (id) {
        const rows = await tx.query(
          `UPDATE ats_surveys SET name = $3, trigger = $4, delay_hours = $5, intro = $6, questions = $7::jsonb, is_active = $8, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 RETURNING id`,
          [id, workspaceId, body.name, body.trigger, body.delayHours, body.intro ?? null, json(body.questions), body.isActive],
        );
        if (!rows[0]) throw new NotFoundError('Survey', id);
      } else {
        await tx.query(
          `INSERT INTO ats_surveys (id, workspace_id, name, trigger, delay_hours, intro, questions, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
          [surveyId, workspaceId, body.name, body.trigger, body.delayHours, body.intro ?? null, json(body.questions), body.isActive],
        );
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'survey', entityId: surveyId, action: id ? 'updated' : 'created' });
      return { id: surveyId };
    });
  }

  async report(actor: Actor, workspaceId: string, query: { days: number; surveyId?: string }) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const { minResponses } = (await loadPrograms(tx, workspaceId)).surveys;
      const params = [workspaceId, query.days, query.surveyId ?? null];
      const where = `i.workspace_id = $1 AND i.sent_at > now() - make_interval(days => $2::int) AND ($3::uuid IS NULL OR i.survey_id = $3)`;
      const [totals] = await tx.query<{ sent: number; responses: number }>(
        `SELECT count(*)::int AS sent, count(i.responded_at)::int AS responses FROM ats_survey_invites i WHERE ${where}`,
        params,
      );
      const scores = await tx.query<{ nps: number }>(`SELECT i.nps FROM ats_survey_invites i WHERE ${where} AND i.nps IS NOT NULL`, params);
      const group = async (expr: string, join = '') => {
        const rows = await tx.query<{ key: string | null; label: string | null; scores: number[] }>(
          `SELECT ${expr} AS key, array_agg(i.nps) AS scores, max(lbl) AS label FROM (
             SELECT i.*, ${join || 'NULL::text'} AS lbl FROM ats_survey_invites i
              LEFT JOIN ats_jobs j ON j.id = i.job_id LEFT JOIN core_users u ON u.id = i.recruiter_id
             WHERE ${where} AND i.nps IS NOT NULL) i GROUP BY 1`,
          params,
        );
        return rows
          .map((r) => ({ key: r.key, label: r.label ?? r.key ?? 'Unknown', responses: r.scores.length, nps: r.scores.length >= minResponses ? npsScore(r.scores) : null }))
          .sort((a, b) => b.responses - a.responses);
      };
      const ratings = await tx.query<{ questionId: string; avg: number; n: number }>(
        `SELECT q.key AS "questionId", round(avg((q.value)::numeric), 2)::float AS avg, count(*)::int AS n
           FROM ats_survey_invites i, jsonb_each_text(COALESCE(i.answers, '{}'::jsonb)) q
          WHERE ${where} AND q.value ~ '^[0-9]+(\\.[0-9]+)?$' GROUP BY 1`,
        params,
      );
      // Comments are shown without names, newest first, only when the group is large enough.
      const comments =
        (totals?.responses ?? 0) >= minResponses
          ? await tx.query(
              `SELECT i.comment, i.nps, i.stage_category AS "stageCategory", date_trunc('week', i.responded_at)::date::text AS week
                 FROM ats_survey_invites i WHERE ${where} AND i.comment IS NOT NULL AND length(trim(i.comment)) > 0
                ORDER BY i.responded_at DESC LIMIT 50`,
              params,
            )
          : [];
      const nps = scores.map((s) => s.nps);
      return {
        minResponses,
        sent: totals?.sent ?? 0,
        responses: totals?.responses ?? 0,
        responseRate: totals?.sent ? Math.round((totals.responses / totals.sent) * 1000) / 10 : 0,
        nps: nps.length >= minResponses ? npsScore(nps) : null,
        // Below the threshold even the split would show how one person answered.
        distribution:
          nps.length >= minResponses
            ? { promoters: nps.filter((s) => s >= 9).length, passives: nps.filter((s) => s >= 7 && s <= 8).length, detractors: nps.filter((s) => s <= 6).length }
            : null,
        byStage: await group('i.stage_category'),
        byJob: await group('i.job_id::text', 'j.title'),
        byRecruiter: await group('i.recruiter_id::text', `trim(concat_ws(' ', u.first_name, u.last_name))`),
        ratings,
        comments,
      };
    });
  }

  // --- Public (token) -------------------------------------------------------------------------

  async open(token: string) {
    return this.sql.read(async (tx) => {
      const row = await this.byToken(tx, token);
      return {
        name: row.name,
        intro: row.intro,
        questions: row.questions,
        companyName: row.companyName,
        jobTitle: row.jobTitle,
        responded: Boolean(row.respondedAt),
        expired: !row.respondedAt && new Date(row.expiresAt).getTime() < Date.now(),
      };
    });
  }

  async answer(token: string, body: z.infer<typeof surveyAnswerBody>) {
    return this.sql.run(async (tx) => {
      const row = await this.byToken(tx, token, true);
      if (row.respondedAt) throw new ConflictError('SURVEY_ANSWERED', 'Thanks, we already have your answers');
      if (new Date(row.expiresAt).getTime() < Date.now()) throw new ConflictError('SURVEY_EXPIRED', 'This survey has closed');
      const questions = row.questions as SurveyQuestion[];
      const answers: Record<string, string | number> = {};
      let nps: number | null = null;
      for (const q of questions) {
        const value = body.answers[q.id];
        if (value === undefined || value === '') {
          if (q.required) throw new ValidationError({ [q.id]: 'Please answer this question' });
          continue;
        }
        if (q.type === 'nps' || q.type === 'rating') {
          const n = Number(value);
          const max = q.type === 'nps' ? 10 : 5;
          if (!Number.isInteger(n) || n < (q.type === 'nps' ? 0 : 1) || n > max) throw new ValidationError({ [q.id]: 'Pick a value on the scale' });
          if (q.type === 'nps') nps = n;
          else answers[q.id] = n;
        } else if (q.type === 'choice') {
          if (!q.options?.includes(String(value))) throw new ValidationError({ [q.id]: 'Pick one of the options' });
          answers[q.id] = String(value);
        } else {
          answers[q.id] = String(value).slice(0, 2000);
        }
      }
      const comment = questions.filter((q) => q.type === 'text').map((q) => answers[q.id]).filter(Boolean).join('\n\n') || null;
      await tx.query(`UPDATE ats_survey_invites SET responded_at = now(), nps = $2, answers = $3::jsonb, comment = $4 WHERE id = $1`, [row.id, nps, json(answers), comment]);
      return { ok: true };
    });
  }

  private async byToken(tx: SqlExecutor, token: string, lock = false) {
    const [row] = await tx.query<{
      id: string;
      name: string;
      intro: string | null;
      questions: unknown;
      companyName: string | null;
      jobTitle: string | null;
      respondedAt: string | null;
      expiresAt: string;
    }>(
      `SELECT i.id, s.name, s.intro, s.questions, cp.name AS "companyName", j.title AS "jobTitle", i.responded_at AS "respondedAt", i.expires_at AS "expiresAt"
         FROM ats_survey_invites i JOIN ats_surveys s ON s.id = i.survey_id
         LEFT JOIN ats_company_profiles cp ON cp.workspace_id = i.workspace_id
         LEFT JOIN ats_jobs j ON j.id = i.job_id
        WHERE i.token_hash = $1${lock ? ' FOR UPDATE OF i' : ''}`,
      [hashToken(token)],
    );
    if (!row) throw new NotFoundError('Survey', 'link');
    return row;
  }

  // --- Job ----------------------------------------------------------------------------------------

  async tick(batch = 200): Promise<{ sent: number }> {
    const surveys = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; name: string; trigger: SurveyTrigger; delayHours: number; createdAt: string }>(
        `SELECT id, workspace_id AS "workspaceId", name, trigger, delay_hours AS "delayHours", created_at AS "createdAt" FROM ats_surveys WHERE is_active`,
      ),
    );
    let sent = 0;
    for (const survey of surveys) {
      if (sent >= batch) break;
      try {
        sent += await this.sql.run((tx) => this.invite(tx, survey, batch - sent));
      } catch (err) {
        this.logger.error({ err, surveyId: survey.id }, 'survey invites failed');
      }
    }
    return { sent };
  }

  private async invite(tx: SqlExecutor, survey: { id: string; workspaceId: string; name: string; trigger: SurveyTrigger; delayHours: number; createdAt: string }, limit: number) {
    const since = new Date(Math.max(new Date(survey.createdAt).getTime(), Date.now() - LOOKBACK_DAYS * 86_400_000)).toISOString();
    const due = await tx.query<{ subjectId: string; applicationId: string; candidateId: string; jobId: string; stageCategory: string; recruiterId: string | null }>(
      `SELECT d.* FROM (${DUE[survey.trigger]}) d
         JOIN ats_candidates c ON c.id = d."candidateId"
        WHERE c.contact_blocked IS NULL AND c.erased_at IS NULL AND c.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM ats_survey_invites x WHERE x.survey_id = $1 AND x.subject_id = d."subjectId")
          AND NOT EXISTS (SELECT 1 FROM ats_survey_invites x WHERE x.candidate_id = d."candidateId" AND x.sent_at > now() - make_interval(days => ${FATIGUE_DAYS}))
        LIMIT $5`,
      [survey.id, survey.workspaceId, survey.delayHours, since, limit],
    );
    const seen = new Set<string>();
    let sent = 0;
    for (const row of due) {
      if (seen.has(row.candidateId)) continue;
      seen.add(row.candidateId);
      const token = randomToken();
      await tx.query(
        `INSERT INTO ats_survey_invites (id, workspace_id, survey_id, candidate_id, application_id, subject_id, job_id, stage_category, recruiter_id, token_hash, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(days => ${RESPONSE_DAYS}))`,
        [randomUUID(), survey.workspaceId, survey.id, row.candidateId, row.applicationId, row.subjectId, row.jobId, row.stageCategory, row.recruiterId, hashToken(token)],
      );
      await this.comms.send(tx, {
        workspaceId: survey.workspaceId,
        category: 'survey',
        applicationId: row.applicationId,
        subject: 'How was your experience with {{company.name}}?',
        body:
          `Hi {{candidate.firstName}},\n\nThank you for your time with us on the {{job.title}} role. We would love to hear how the process felt — it takes under a minute ` +
          `and your answers are reported anonymously.\n\n${this.comms.link(`/careers/survey/${token}`)}\n\n{{recruiter.name}}`,
        inApp: null,
      });
      sent += 1;
    }
    return sent;
  }
}
