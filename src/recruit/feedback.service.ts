import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../common/logger.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import type { Actor } from '../types/actor.js';
import { hiringTeamIds, staffPageUrl } from './application-core.js';
import { json, RECRUIT_SLUGS, recordEvent, userName } from './common.js';
import type { RecruitAccess, RecruitScope } from './recruit-access.js';
import type { feedbackBody } from './schemas.js';

type Criterion = { id: string; label: string; description?: string | null; weight?: number };

type FeedbackRow = {
  id: string;
  interviewId: string | null;
  interviewTitle: string | null;
  applicationId: string;
  authorId: string;
  authorName: string;
  authorAvatar: string | null;
  ratings: { criterionId: string; label: string; score: number | null; note?: string | null }[];
  overallScore: number | null;
  strengths: string | null;
  improvements: string | null;
  summary: string | null;
  recommendation: 'strong_hire' | 'hire' | 'hold' | 'reject' | null;
  status: 'draft' | 'submitted';
  submittedAt: string | null;
  updatedAt: string;
};

const FEEDBACK_SELECT = `
  SELECT f.id, f.interview_id AS "interviewId", i.title AS "interviewTitle", f.application_id AS "applicationId",
         f.author_id AS "authorId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "authorName", e.avatar_url AS "authorAvatar",
         f.ratings, f.overall_score::float AS "overallScore", f.strengths, f.improvements, f.summary, f.recommendation,
         f.status, f.submitted_at AS "submittedAt", f.updated_at AS "updatedAt"
    FROM ats_feedback f
    JOIN core_users u ON u.id = f.author_id
    LEFT JOIN peo_employees e ON e.user_id = f.author_id AND e.workspace_id = f.workspace_id AND e.deleted_at IS NULL
    LEFT JOIN ats_interviews i ON i.id = f.interview_id`;

const DEFAULT_SCORECARD: Criterion[] = [
  { id: 'technical', label: 'Technical skills', weight: 2 },
  { id: 'problem_solving', label: 'Problem solving', weight: 2 },
  { id: 'communication', label: 'Communication', weight: 1 },
  { id: 'culture', label: 'Culture & values', weight: 1 },
  { id: 'experience', label: 'Relevant experience', weight: 1 },
];

const REC_WEIGHT = { strong_hire: 2, hire: 1, hold: 0, reject: -2 } as const;

export class FeedbackService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
    private readonly logger: Logger,
  ) {}

  private async scorecardFor(tx: SqlExecutor, applicationId: string, interviewId: string | null): Promise<Criterion[]> {
    if (interviewId) {
      const [iv] = await tx.query<{ scorecard: Criterion[] }>(`SELECT scorecard FROM ats_interviews WHERE id = $1 AND application_id = $2`, [interviewId, applicationId]);
      if (!iv) throw new NotFoundError('Interview', interviewId);
      if (Array.isArray(iv.scorecard) && iv.scorecard.length) return iv.scorecard;
    }
    const [job] = await tx.query<{ scorecard: Criterion[] | null }>(
      `SELECT j.scorecard FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id WHERE a.id = $1`,
      [applicationId],
    );
    return Array.isArray(job?.scorecard) && job.scorecard.length ? job.scorecard : DEFAULT_SCORECARD;
  }

  private async hideOthers(tx: SqlExecutor, scope: RecruitScope, workspaceId: string, jobId: string): Promise<boolean> {
    if (this.access.isRecruiter(scope)) return false;
    const roles = await this.access.jobRoles(tx, jobId, scope.userId);
    if (roles.some((r) => r === 'hiring_manager' || r === 'recruiter' || r === 'owner')) return false;
    const [settings] = await tx.query<{ hide: boolean }>(`SELECT hide_feedback_until_submitted AS hide FROM ats_workspace_settings WHERE workspace_id = $1`, [workspaceId]);
    return settings?.hide ?? true;
  }

  /** The caller's own draft/submission plus the scorecard to fill in. */
  async mine(actor: Actor, workspaceId: string, applicationId: string, interviewId: string | null) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      await this.access.requireApplication(tx, scope, applicationId);
      const scorecard = await this.scorecardFor(tx, applicationId, interviewId);
      const [row] = await tx.query<FeedbackRow>(
        `${FEEDBACK_SELECT} WHERE f.application_id = $1 AND f.author_id = $2 AND f.interview_id IS NOT DISTINCT FROM $3::uuid`,
        [applicationId, actor.userId, interviewId],
      );
      return { scorecard, feedback: row ?? null };
    });
  }

  async save(actor: Actor, workspaceId: string, body: z.infer<typeof feedbackBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, body.applicationId);
      const interviewId = body.interviewId ?? null;
      if (interviewId) {
        const [p] = await tx.query<{ ok: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM ats_interview_participants WHERE interview_id = $1 AND user_id = $2)
                  OR EXISTS (SELECT 1 FROM ats_interviews WHERE id = $1 AND organizer_id = $2) AS ok`,
          [interviewId, actor.userId],
        );
        if (!p?.ok && !this.access.isRecruiter(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the interview panel can leave feedback for this interview');
      }
      const scored = body.ratings.filter((r) => typeof r.score === 'number');
      const scorecard = await this.scorecardFor(tx, body.applicationId, interviewId);
      const weights = new Map(scorecard.map((c) => [c.id, c.weight ?? 1]));
      const totalWeight = scored.reduce((n, r) => n + (weights.get(r.criterionId) ?? 1), 0);
      const overall = totalWeight ? scored.reduce((n, r) => n + (r.score ?? 0) * (weights.get(r.criterionId) ?? 1), 0) / totalWeight : null;
      if (body.submit) {
        const missing: Record<string, string> = {};
        if (!body.recommendation) missing.recommendation = 'Choose a recommendation';
        if (!scored.length) missing.ratings = 'Rate at least one criterion';
        if (Object.keys(missing).length) throw new ConflictError('FEEDBACK_INCOMPLETE', 'Complete the scorecard before submitting', { fields: missing });
      }
      const [existing] = await tx.query<{ id: string; status: string }>(
        `SELECT id, status FROM ats_feedback WHERE application_id = $1 AND author_id = $2 AND interview_id IS NOT DISTINCT FROM $3::uuid FOR UPDATE`,
        [body.applicationId, actor.userId, interviewId],
      );
      const status = body.submit || existing?.status === 'submitted' ? 'submitted' : 'draft';
      const id = existing?.id ?? randomUUID();
      const values = [json(body.ratings), overall === null ? null : Math.round(overall * 100) / 100, body.strengths ?? null, body.improvements ?? null, body.summary ?? null, body.recommendation ?? null, status];
      if (existing) {
        await tx.query(
          `UPDATE ats_feedback
              SET ratings = $2, overall_score = $3, strengths = $4, improvements = $5, summary = $6, recommendation = $7, status = $8,
                  submitted_at = CASE WHEN $8 = 'submitted' THEN COALESCE(submitted_at, now()) ELSE submitted_at END, updated_at = now()
            WHERE id = $1`,
          [id, ...values],
        );
      } else {
        await tx.query(
          `INSERT INTO ats_feedback (id, workspace_id, interview_id, application_id, author_id, ratings, overall_score, strengths, improvements, summary, recommendation, status, submitted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $12 = 'submitted' THEN now() END)`,
          [id, workspaceId, interviewId, body.applicationId, actor.userId, ...values],
        );
      }
      const firstSubmit = status === 'submitted' && existing?.status !== 'submitted';
      if (firstSubmit || (existing?.status === 'submitted' && status === 'submitted')) {
        const name = await userName(tx, actor.userId);
        await recordEvent(tx, {
          workspaceId,
          applicationId: body.applicationId,
          candidateId: app.candidateId,
          actor: { type: 'user', id: actor.userId, name },
          type: firstSubmit ? 'feedback_submitted' : 'feedback_updated',
          data: { feedbackId: id, interviewId, recommendation: body.recommendation ?? null, overallScore: values[1] },
        });
        if (firstSubmit) {
          const [meta] = await tx.query<{ organizationId: string; candidateName: string }>(
            `SELECT j.organization_id AS "organizationId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName"
               FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_candidates c ON c.id = a.candidate_id WHERE a.id = $1`,
            [body.applicationId],
          );
          const team = await hiringTeamIds(tx, app.jobId, ['recruiter', 'hiring_manager']);
          await this.notifier.notifyMany(tx, team, {
            workspaceId,
            title: `${name} submitted feedback for ${meta?.candidateName ?? 'a candidate'}`,
            body: body.recommendation ? `Recommendation: ${body.recommendation.replace('_', ' ')}` : undefined,
            kind: 'recruit.feedback',
            actionUrl: meta ? staffPageUrl(meta.organizationId, workspaceId, `applications/${body.applicationId}?tab=feedback`) : null,
            actorId: actor.userId,
          });
        }
      }
      const [row] = await tx.query<FeedbackRow>(`${FEEDBACK_SELECT} WHERE f.id = $1`, [id]);
      return row;
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const [row] = await tx.query<{ authorId: string; status: string }>(`SELECT author_id AS "authorId", status FROM ats_feedback WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      if (!row) throw new NotFoundError('Feedback', id);
      if (row.authorId !== actor.userId) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You can only discard your own draft');
      if (row.status !== 'draft') throw new ConflictError('FEEDBACK_SUBMITTED', 'Submitted feedback cannot be deleted');
      await tx.query(`DELETE FROM ats_feedback WHERE id = $1`, [id]);
      return { ok: true };
    });
  }

  /** Consolidated report for an application, respecting blind-review rules. */
  async report(actor: Actor, workspaceId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId);
      const rows = await tx.query<FeedbackRow>(`${FEEDBACK_SELECT} WHERE f.application_id = $1 ORDER BY f.submitted_at NULLS LAST, f.updated_at`, [applicationId]);
      const submitted = rows.filter((r) => r.status === 'submitted');
      const mineSubmitted = submitted.some((r) => r.authorId === actor.userId);
      const blind = !mineSubmitted && (await this.hideOthers(tx, scope, workspaceId, app.jobId));
      const visible = blind ? rows.filter((r) => r.authorId === actor.userId) : rows.filter((r) => r.status === 'submitted' || r.authorId === actor.userId);

      const expected = await tx.query<{ interviewId: string; title: string; startsAt: string | null; status: string; userId: string; name: string; role: string }>(
        `SELECT i.id AS "interviewId", i.title, i.starts_at AS "startsAt", i.status, p.user_id AS "userId",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS name, p.role
           FROM ats_interviews i
           JOIN ats_interview_participants p ON p.interview_id = i.id AND p.role <> 'observer'
           JOIN core_users u ON u.id = p.user_id
          WHERE i.application_id = $1 AND i.status IN ('scheduled','in_progress','completed')
          ORDER BY i.starts_at NULLS LAST`,
        [applicationId],
      );
      const panel = expected.map((e) => {
        const fb = rows.find((r) => r.authorId === e.userId && r.interviewId === e.interviewId);
        const due = e.status === 'completed' || (e.startsAt !== null && new Date(e.startsAt).getTime() < Date.now());
        return { ...e, feedbackStatus: fb?.status === 'submitted' ? 'submitted' : fb ? 'draft' : due ? 'pending' : 'upcoming', submittedAt: fb?.submittedAt ?? null };
      });

      const summarySource = blind ? [] : submitted;
      const criteria = new Map<string, { label: string; scores: number[] }>();
      for (const fb of summarySource) {
        for (const r of fb.ratings) {
          if (typeof r.score !== 'number') continue;
          const entry = criteria.get(r.criterionId) ?? { label: r.label, scores: [] };
          entry.scores.push(r.score);
          criteria.set(r.criterionId, entry);
        }
      }
      const recommendations = { strong_hire: 0, hire: 0, hold: 0, reject: 0 };
      for (const fb of summarySource) if (fb.recommendation) recommendations[fb.recommendation]++;
      const overallScores = summarySource.map((f) => f.overallScore).filter((n): n is number => typeof n === 'number');
      const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
      const recCount = Object.values(recommendations).reduce((a, b) => a + b, 0);
      const lean = recCount
        ? Object.entries(recommendations).reduce((n, [k, v]) => n + REC_WEIGHT[k as keyof typeof REC_WEIGHT] * v, 0) / recCount
        : null;
      const spread = overallScores.length > 1 ? Math.max(...overallScores) - Math.min(...overallScores) : 0;
      const consensus =
        lean === null
          ? null
          : {
              label: lean >= 1.25 ? 'Strong hire' : lean >= 0.5 ? 'Lean hire' : lean > -0.5 ? 'Mixed' : lean > -1.25 ? 'Lean no hire' : 'No hire',
              score: Math.round(lean * 100) / 100,
              disagreement: spread >= 2 || (recommendations.reject > 0 && recommendations.strong_hire + recommendations.hire > 0),
            };

      return {
        blind,
        blindReason: blind ? 'Submit your own feedback to see what the rest of the panel thought.' : null,
        feedback: visible,
        panel,
        summary: blind
          ? null
          : {
              submitted: submitted.length,
              expected: panel.length,
              overallAverage: avg(overallScores),
              criteria: [...criteria.entries()].map(([id, c]) => ({ id, label: c.label, average: avg(c.scores), count: c.scores.length, min: Math.min(...c.scores), max: Math.max(...c.scores) })),
              recommendations,
              consensus,
            },
        canSeeAll: !blind,
      };
    });
  }

  /** Feedback the caller still owes, newest interviews first. */
  async pending(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      return tx.query(
        `SELECT i.id AS "interviewId", i.title, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.application_id AS "applicationId",
                j.title AS "jobTitle", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                f.id AS "draftId", f.updated_at AS "draftUpdatedAt"
           FROM ats_interviews i
           JOIN ats_interview_participants p ON p.interview_id = i.id AND p.user_id = $2 AND p.role <> 'observer'
           JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_candidates c ON c.id = i.candidate_id
           LEFT JOIN ats_feedback f ON f.interview_id = i.id AND f.author_id = $2
          WHERE i.workspace_id = $1 AND i.status IN ('in_progress','completed','scheduled')
            AND COALESCE(i.ends_at, i.starts_at) < now()
            AND (f.id IS NULL OR f.status = 'draft')
          ORDER BY i.starts_at DESC LIMIT 100`,
        [workspaceId, actor.userId],
      );
    });
  }

  /** Nudges interviewers once when feedback is overdue (per-workspace SLA). */
  async remindersTick() {
    const due = await this.sql.read((tx) =>
      tx.query<{ interviewId: string; workspaceId: string; organizationId: string; applicationId: string; title: string; candidateName: string; userIds: string[] }>(
        `SELECT i.id AS "interviewId", i.workspace_id AS "workspaceId", j.organization_id AS "organizationId", i.application_id AS "applicationId",
                i.title, trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                array_agg(p.user_id) FILTER (WHERE f.id IS NULL OR f.status = 'draft') AS "userIds"
           FROM ats_interviews i
           JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_candidates c ON c.id = i.candidate_id
           JOIN ats_interview_participants p ON p.interview_id = i.id AND p.role <> 'observer'
           LEFT JOIN ats_feedback f ON f.interview_id = i.id AND f.author_id = p.user_id
           LEFT JOIN ats_workspace_settings s ON s.workspace_id = i.workspace_id
          WHERE i.status IN ('completed','in_progress','scheduled')
            AND COALESCE(i.ends_at, i.starts_at) < now() - make_interval(hours => COALESCE(s.feedback_due_hours, 24))
            AND COALESCE(i.ends_at, i.starts_at) > now() - interval '14 days'
            AND NOT (i.reminders_sent ? 'feedback')
          GROUP BY i.id, j.organization_id, c.first_name, c.last_name
          LIMIT 100`,
      ),
    );
    for (const row of due) {
      await this.sql
        .run(async (tx) => {
          await tx.query(`UPDATE ats_interviews SET reminders_sent = reminders_sent || jsonb_build_object('feedback', now()::text) WHERE id = $1`, [row.interviewId]);
          if (!row.userIds?.length) return;
          await this.notifier.notifyMany(tx, row.userIds, {
            workspaceId: row.workspaceId,
            title: `Feedback overdue: ${row.candidateName}`,
            body: `Please submit your scorecard for “${row.title}”.`,
            kind: 'recruit.feedback_due',
            actionUrl: staffPageUrl(row.organizationId, row.workspaceId, `applications/${row.applicationId}?tab=feedback&interview=${row.interviewId}`),
          });
        })
        .catch((err: unknown) => this.logger.error({ err, interviewId: row.interviewId }, 'feedback reminder failed'));
    }
  }

  static readonly defaultScorecard = DEFAULT_SCORECARD;
}
