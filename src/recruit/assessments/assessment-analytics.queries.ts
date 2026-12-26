import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { BreakdownItem } from './attempts.service.js';

/**
 * Read-only aggregates for assessment analytics. Every query takes an `InviteFilter` built by the
 * service (workspace, access scope, dates, job) over `ats_assessment_invites i` joined to
 * `ats_applications ap`; numbers that need judgement are computed in `psychometrics.ts`.
 */
export type InviteFilter = { where: string; params: unknown[] };

/** Graded attempts read for item analysis; newer attempts win beyond this. */
export const MAX_ANALYSED_ATTEMPTS = 5000;

const FROM = `FROM ats_assessment_invites i LEFT JOIN ats_applications ap ON ap.id = i.application_id`;

const RAN_OUT = `(i.deadline_at IS NOT NULL AND i.submitted_at >= i.deadline_at - interval '5 seconds')
   OR EXISTS (SELECT 1 FROM ats_application_events e
               WHERE e.application_id = i.application_id AND e.type = 'assessment_submitted'
                 AND e.data->>'inviteId' = i.id::text AND (e.data->>'automatic')::boolean)`;

export type FunnelRow = {
  invited: number;
  started: number;
  completed: number;
  graded: number;
  awaitingReview: number;
  neverStarted: number;
  abandoned: number;
  cancelled: number;
  open: number;
  ranOutOfTime: number;
  medianMinutes: number | null;
};

const FUNNEL_COLUMNS = `
  count(*) FILTER (WHERE i.status <> 'cancelled')::int AS invited,
  count(*) FILTER (WHERE i.started_at IS NOT NULL)::int AS started,
  count(*) FILTER (WHERE i.status IN ('submitted','graded'))::int AS completed,
  count(*) FILTER (WHERE i.status = 'graded')::int AS graded,
  count(*) FILTER (WHERE i.status = 'submitted')::int AS "awaitingReview",
  count(*) FILTER (WHERE i.status = 'expired' AND i.started_at IS NULL)::int AS "neverStarted",
  count(*) FILTER (WHERE i.status = 'expired' AND i.started_at IS NOT NULL)::int AS abandoned,
  count(*) FILTER (WHERE i.status = 'cancelled')::int AS cancelled,
  count(*) FILTER (WHERE i.status IN ('invited','started'))::int AS open,
  count(*) FILTER (WHERE i.status IN ('submitted','graded') AND (${RAN_OUT}))::int AS "ranOutOfTime",
  (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM i.submitted_at - i.started_at) / 60)
     FILTER (WHERE i.submitted_at IS NOT NULL AND i.started_at IS NOT NULL))::float AS "medianMinutes"`;

export async function funnel(tx: SqlExecutor, f: InviteFilter): Promise<FunnelRow> {
  const [row] = await tx.query<FunnelRow>(`SELECT ${FUNNEL_COLUMNS} ${FROM} WHERE ${f.where}`, f.params);
  return row!;
}

export type OverviewRow = FunnelRow & {
  assessmentId: string;
  name: string;
  kind: string;
  status: string;
  passScorePct: number;
  avgScore: number | null;
  medianScore: number | null;
  passed: number;
};

/** One row per assessment with any invitation matching the filter. */
export async function overview(tx: SqlExecutor, f: InviteFilter): Promise<OverviewRow[]> {
  return tx.query<OverviewRow>(
    `SELECT a.id AS "assessmentId", a.name, a.kind, a.status, a.pass_score_pct AS "passScorePct", ${FUNNEL_COLUMNS},
            avg(i.score_pct) FILTER (WHERE i.status = 'graded')::float AS "avgScore",
            (percentile_cont(0.5) WITHIN GROUP (ORDER BY i.score_pct) FILTER (WHERE i.status = 'graded'))::float AS "medianScore",
            count(*) FILTER (WHERE i.status = 'graded' AND i.score_pct >= a.pass_score_pct)::int AS passed
       ${FROM} JOIN ats_assessments a ON a.id = i.assessment_id
      WHERE ${f.where} AND a.deleted_at IS NULL
      GROUP BY a.id ORDER BY count(*) DESC, a.name`,
    f.params,
  );
}

export type GradedAttempt = {
  id: string;
  candidateId: string;
  candidateName: string;
  jobTitle: string | null;
  pct: number;
  score: number;
  max: number;
  breakdown: BreakdownItem[];
  /** questionId → chosen option ids, for choice questions only. */
  choices: Record<string, string[]>;
  tabSwitches: number;
  pastes: number;
  minutes: number | null;
  outcome: string | null;
  submittedAt: string;
};

export async function gradedAttempts(tx: SqlExecutor, f: InviteFilter, limit = MAX_ANALYSED_ATTEMPTS): Promise<GradedAttempt[]> {
  return tx.query<GradedAttempt>(
    `SELECT i.id, i.candidate_id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle",
            i.score_pct::float AS pct, COALESCE(i.final_score, 0)::float AS score, COALESCE(i.max_score, 0)::float AS max, i.breakdown,
            COALESCE((SELECT jsonb_object_agg(e.key, e.value->'choice') FROM jsonb_each(i.answers) e WHERE jsonb_typeof(e.value->'choice') = 'array'), '{}'::jsonb) AS choices,
            COALESCE((i.integrity->>'tabSwitches')::int, 0) AS "tabSwitches", COALESCE((i.integrity->>'pastes')::int, 0) AS pastes,
            (extract(epoch FROM i.submitted_at - i.started_at) / 60)::float AS minutes, ap.status AS outcome, i.submitted_at AS "submittedAt"
       ${FROM} JOIN ats_candidates c ON c.id = i.candidate_id LEFT JOIN ats_jobs j ON j.id = ap.job_id
      WHERE ${f.where} AND i.status = 'graded' AND i.score_pct IS NOT NULL
      ORDER BY i.submitted_at DESC LIMIT ${Math.max(1, Math.floor(limit))}`,
    f.params,
  );
}

export type QuestionFacts = { id: string; title: string; type: string; difficulty: string; options: { id: string; text: string; correct?: boolean }[] };

export async function questionFacts(tx: SqlExecutor, workspaceId: string, ids: readonly string[]): Promise<Map<string, QuestionFacts>> {
  if (!ids.length) return new Map();
  const rows = await tx.query<QuestionFacts>(`SELECT id, title, type, difficulty, options FROM ats_questions WHERE workspace_id = $1 AND id = ANY($2::uuid[])`, [workspaceId, ids]);
  return new Map(rows.map((r) => [r.id, r]));
}
