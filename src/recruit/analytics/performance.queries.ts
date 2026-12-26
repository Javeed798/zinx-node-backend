import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { JobFillFacts, Recommendation, StageExit } from './metrics.js';

/**
 * A prepared application filter: `where` uses `$1..$n` over `params` with alias `a` for
 * `ats_applications` (workspace, job, department, recruiter and row-level job visibility).
 * Each query copies `params` and appends its own values, so one filter serves them all.
 */
export type AppFilter = { where: string; params: readonly unknown[] };
export type JobFilter = { where: string; params: readonly unknown[] };
export type Range = { from: Date; to: Date };

const withRange = (f: AppFilter | JobFilter, r: Range) => {
  const params = [...f.params, r.from, r.to];
  return { params, from: `$${params.length - 1}`, to: `$${params.length}` };
};

export type InterviewOutcomeRow = { status: string; n: number };

/** Interviews due in the range (start time passed), by status. */
export function interviewOutcomes(tx: SqlExecutor, f: AppFilter, r: Range) {
  const p = withRange(f, r);
  return tx.query<InterviewOutcomeRow>(
    `SELECT i.status, count(*)::int AS n
       FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
      WHERE ${f.where} AND i.starts_at BETWEEN ${p.from} AND ${p.to} AND i.starts_at < now() AND i.status <> 'pending_schedule'
      GROUP BY i.status`,
    p.params,
  );
}

export type WorkloadRow = {
  userId: string;
  name: string;
  scheduled: number;
  completed: number;
  noShows: number;
  upcoming: number;
  hours: number | null;
  feedbackSubmitted: number;
  feedbackPending: number;
  feedbackOverdue: number;
  avgHoursToSubmit: number | null;
  strongHire: number;
  hire: number;
  hold: number;
  reject: number;
};

/** Per interviewer (lead or interviewer seat; shadows and observers excluded). */
export function interviewerWorkload(tx: SqlExecutor, f: AppFilter, r: Range, feedbackDueHours: number) {
  const p = withRange(f, r);
  p.params.push(feedbackDueHours);
  const due = `$${p.params.length}`;
  return tx.query<WorkloadRow>(
    `WITH iv AS (
       SELECT i.id, i.status, i.starts_at, COALESCE(i.ends_at, i.starts_at + make_interval(mins => i.duration_minutes)) AS ends_at, i.duration_minutes, p.user_id
         FROM ats_interviews i
         JOIN ats_applications a ON a.id = i.application_id
         JOIN ats_interview_participants p ON p.interview_id = i.id AND p.role IN ('lead','interviewer')
        WHERE ${f.where} AND i.starts_at BETWEEN ${p.from} AND ${p.to}
     )
     SELECT iv.user_id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name,
            count(*) FILTER (WHERE iv.status <> 'cancelled')::int AS scheduled,
            count(*) FILTER (WHERE iv.status = 'completed')::int AS completed,
            count(*) FILTER (WHERE iv.status = 'no_show')::int AS "noShows",
            count(*) FILTER (WHERE iv.status IN ('scheduled','in_progress') AND iv.starts_at > now())::int AS upcoming,
            round(sum(iv.duration_minutes) FILTER (WHERE iv.status = 'completed') / 60.0, 1)::float AS hours,
            count(*) FILTER (WHERE iv.status = 'completed' AND f.status = 'submitted')::int AS "feedbackSubmitted",
            count(*) FILTER (WHERE iv.status = 'completed' AND f.status IS DISTINCT FROM 'submitted')::int AS "feedbackPending",
            count(*) FILTER (WHERE iv.status = 'completed' AND f.status IS DISTINCT FROM 'submitted'
                               AND iv.ends_at + make_interval(hours => ${due}::int) < now())::int AS "feedbackOverdue",
            round(avg(greatest(0, extract(epoch FROM f.submitted_at - iv.ends_at)) / 3600) FILTER (WHERE f.status = 'submitted')::numeric, 1)::float AS "avgHoursToSubmit",
            count(*) FILTER (WHERE f.status = 'submitted' AND f.recommendation = 'strong_hire')::int AS "strongHire",
            count(*) FILTER (WHERE f.status = 'submitted' AND f.recommendation = 'hire')::int AS hire,
            count(*) FILTER (WHERE f.status = 'submitted' AND f.recommendation = 'hold')::int AS hold,
            count(*) FILTER (WHERE f.status = 'submitted' AND f.recommendation = 'reject')::int AS reject
       FROM iv
       JOIN core_users u ON u.id = iv.user_id
       LEFT JOIN ats_feedback f ON f.interview_id = iv.id AND f.author_id = iv.user_id
      GROUP BY iv.user_id, u.first_name, u.last_name
      ORDER BY scheduled DESC, name
      LIMIT 200`,
    p.params,
  );
}

export type DecidedRecommendationRow = { userId: string; recommendation: Recommendation; outcome: 'hired' | 'rejected' };

/** Each author's latest submitted recommendation per decided candidate, submitted in the range. */
export function decidedRecommendations(tx: SqlExecutor, f: AppFilter, r: Range) {
  const p = withRange(f, r);
  return tx.query<DecidedRecommendationRow>(
    `SELECT DISTINCT ON (fb.author_id, fb.application_id) fb.author_id AS "userId", fb.recommendation, a.status AS outcome
       FROM ats_feedback fb JOIN ats_applications a ON a.id = fb.application_id
      WHERE ${f.where} AND fb.status = 'submitted' AND fb.recommendation IS NOT NULL AND a.status IN ('hired','rejected')
        AND fb.submitted_at BETWEEN ${p.from} AND ${p.to}
      ORDER BY fb.author_id, fb.application_id, fb.submitted_at DESC`,
    p.params,
  );
}

export type JobFillRow = JobFillFacts & { status: string; hiringManagerId: string | null; departmentName: string | null };

/**
 * Jobs that have been live, with one fill instant per seat: an accepted offer's response time,
 * else the hire time. A candidate who accepted and is still in process holds a seat; one who
 * later withdrew does not.
 */
export function jobFills(tx: SqlExecutor, f: JobFilter) {
  return tx.query<JobFillRow>(
    `SELECT j.id AS "jobId", j.title, j.status, j.vacancies, j.published_at AS "openedAt", j.hiring_manager_id AS "hiringManagerId", d.name AS "departmentName",
            COALESCE(array_agg(to_char(COALESCE(o.responded_at, a.hired_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                     FILTER (WHERE (a.status = 'hired' OR o.responded_at IS NOT NULL) AND COALESCE(o.responded_at, a.hired_at) IS NOT NULL), '{}') AS fills
       FROM ats_jobs j
       LEFT JOIN cfg_options d ON d.id = j.department_id
       LEFT JOIN ats_applications a ON a.job_id = j.id AND a.status IN ('hired','active')
       LEFT JOIN LATERAL (
            SELECT o.responded_at FROM ats_offers o
             WHERE o.application_id = a.id AND o.status = 'accepted' ORDER BY o.responded_at DESC NULLS LAST LIMIT 1
       ) o ON true
      WHERE ${f.where} AND j.published_at IS NOT NULL
      GROUP BY j.id, d.name`,
    [...f.params],
  );
}

export type OfferOutcomeRow = { hiringManagerId: string | null; accepted: number; declined: number; expired: number };

/** Offers that reached a final answer in the range, by the job's hiring manager. */
export function offerOutcomes(tx: SqlExecutor, f: AppFilter, r: Range) {
  const p = withRange(f, r);
  return tx.query<OfferOutcomeRow>(
    `SELECT j.hiring_manager_id AS "hiringManagerId",
            count(*) FILTER (WHERE o.status = 'accepted')::int AS accepted,
            count(*) FILTER (WHERE o.status = 'declined')::int AS declined,
            count(*) FILTER (WHERE o.status = 'expired')::int AS expired
       FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id JOIN ats_jobs j ON j.id = o.job_id
      WHERE ${f.where} AND o.status IN ('accepted','declined','expired')
        AND COALESCE(o.responded_at, o.updated_at) BETWEEN ${p.from} AND ${p.to}
      GROUP BY j.hiring_manager_id`,
    p.params,
  );
}

export type ApprovalRow = { userId: string; decided: number; pending: number; avgHours: number | null };

/**
 * Offer approvals per approver. A step's clock starts when it became that approver's turn: the
 * latest submission of the offer, or the previous step's last decision if later.
 */
export function approvalTurnaround(tx: SqlExecutor, f: AppFilter, r: Range) {
  const p = withRange(f, r);
  return tx.query<ApprovalRow>(
    `WITH ap AS (
       SELECT ap.approver_id, ap.status, ap.decided_at, o.status AS offer_status,
              greatest(
                (SELECT max(e.created_at) FROM ats_application_events e
                  WHERE e.application_id = o.application_id AND e.type = 'offer_submitted' AND e.data->>'offerId' = o.id::text
                    AND e.created_at <= COALESCE(ap.decided_at, now())),
                (SELECT max(prev.decided_at) FROM ats_offer_approvals prev WHERE prev.offer_id = ap.offer_id AND prev.step < ap.step)
              ) AS turn_at
         FROM ats_offer_approvals ap JOIN ats_offers o ON o.id = ap.offer_id JOIN ats_applications a ON a.id = o.application_id
        WHERE ${f.where}
     )
     SELECT approver_id AS "userId",
            count(*) FILTER (WHERE status IN ('approved','rejected') AND decided_at BETWEEN ${p.from} AND ${p.to})::int AS decided,
            count(*) FILTER (WHERE status = 'pending' AND offer_status = 'pending_approval')::int AS pending,
            round(avg(greatest(0, extract(epoch FROM decided_at - turn_at)) / 3600)
                  FILTER (WHERE status IN ('approved','rejected') AND decided_at BETWEEN ${p.from} AND ${p.to} AND turn_at IS NOT NULL)::numeric, 1)::float AS "avgHours"
       FROM ap GROUP BY approver_id`,
    p.params,
  );
}

/**
 * Closed applications (applied in the range) by the stage they left from and how. The stage
 * comes from the exit event; the current stage is the fallback for rows without one.
 */
export function stageExits(tx: SqlExecutor, datedFilter: AppFilter) {
  return tx.query<StageExit>(
    `WITH apps AS (SELECT a.id, a.status, a.stage_id FROM ats_applications a WHERE ${datedFilter.where} AND a.status IN ('withdrawn','rejected')),
          last_exit AS (
            SELECT DISTINCT ON (e.application_id) e.application_id, e.from_stage_id
              FROM ats_application_events e LEFT JOIN ats_pipeline_stages ts ON ts.id = e.to_stage_id
             WHERE e.application_id IN (SELECT id FROM apps) AND e.from_stage_id IS NOT NULL
               AND (e.type IN ('withdrawn','rejected') OR (e.type = 'stage_changed' AND ts.category IN ('withdrawn','rejected')))
             ORDER BY e.application_id, e.created_at DESC
          )
     SELECT COALESCE(fs.category, cs.category) AS category, apps.status AS kind, count(*)::int AS n
       FROM apps
       LEFT JOIN last_exit le ON le.application_id = apps.id
       LEFT JOIN ats_pipeline_stages fs ON fs.id = le.from_stage_id
       JOIN ats_pipeline_stages cs ON cs.id = apps.stage_id
      GROUP BY 1, 2`,
    [...datedFilter.params],
  );
}

export type AssessmentFunnelRow = { sent: number; completed: number; abandoned: number; open: number };

/** Assessment invitations sent in the range (cancelled ones excluded). */
export async function assessmentFunnel(tx: SqlExecutor, f: AppFilter, r: Range): Promise<AssessmentFunnelRow> {
  const p = withRange(f, r);
  const [row] = await tx.query<AssessmentFunnelRow>(
    `SELECT count(*)::int AS sent,
            count(*) FILTER (WHERE i.status IN ('submitted','graded'))::int AS completed,
            count(*) FILTER (WHERE i.status = 'expired' OR (i.status IN ('invited','started') AND i.expires_at < now()))::int AS abandoned,
            count(*) FILTER (WHERE i.status IN ('invited','started') AND i.expires_at >= now())::int AS open
       FROM ats_assessment_invites i JOIN ats_applications a ON a.id = i.application_id
      WHERE ${f.where} AND i.status <> 'cancelled' AND i.created_at BETWEEN ${p.from} AND ${p.to}`,
    p.params,
  );
  return row ?? { sent: 0, completed: 0, abandoned: 0, open: 0 };
}

export function userNames(tx: SqlExecutor, ids: readonly string[]) {
  if (!ids.length) return Promise.resolve([] as { id: string; name: string }[]);
  return tx.query<{ id: string; name: string }>(`SELECT id, trim(concat_ws(' ', first_name, last_name)) AS name FROM core_users WHERE id = ANY($1::uuid[])`, [ids]);
}
