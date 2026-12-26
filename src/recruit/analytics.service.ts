import type { z } from 'zod';

import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { audit, RECRUIT_SLUGS } from './common.js';
import type { RecruitAccess, RecruitScope } from './recruit-access.js';
import type { analyticsQuery, exportQuery } from './schemas.js';
import { METRIC_DEFINITIONS } from './analytics/metric-definitions.js';
import { dropOffByStage, jobFill, mean, median, percent, recommendationAlignment } from './analytics/metrics.js';
import * as q from './analytics/performance.queries.js';
import { renderTabular } from './analytics/tabular-export.js';
import type { AppFilter, DecidedRecommendationRow, JobFilter } from './analytics/performance.queries.js';

type Filters = z.infer<typeof analyticsQuery>;

const FUNNEL = ['applied', 'screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired'] as const;
const FUNNEL_LABEL: Record<string, string> = {
  applied: 'Applied',
  screening: 'Screening',
  review: 'Review',
  shortlisted: 'Shortlisted',
  assessment: 'Assessment',
  interview: 'Interview',
  final: 'Final review',
  selected: 'Selected',
  offer: 'Offer',
  hired: 'Hired',
};

const round = (n: number | null | undefined, d = 1) => (n === null || n === undefined || Number.isNaN(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

export class RecruitAnalyticsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  private range(f: Filters) {
    const to = f.to ? new Date(`${f.to}T23:59:59.999Z`) : new Date();
    const from = f.from ? new Date(`${f.from}T00:00:00Z`) : new Date(to.getTime() - 89 * 86_400_000);
    return { from, to };
  }

  /** Builds the shared application filter (date range on applied_at, job/department/recruiter, row-level visibility). */
  private async appFilter(tx: SqlExecutor, scope: RecruitScope, f: Filters, params: unknown[], alias = 'a', dated = true) {
    const where: string[] = [`${alias}.workspace_id = $1`];
    params.push(scope.workspaceId);
    const add = (clause: string, value: unknown) => {
      params.push(value);
      where.push(clause.replaceAll('$?', `$${params.length}`));
    };
    if (dated) {
      const { from, to } = this.range(f);
      add(`${alias}.applied_at >= $?`, from);
      add(`${alias}.applied_at <= $?`, to);
    }
    if (f.jobId) add(`${alias}.job_id = $?`, f.jobId);
    if (f.departmentId) add(`${alias}.job_id IN (SELECT id FROM ats_jobs WHERE department_id = $?)`, f.departmentId);
    if (f.recruiterId) add(`${alias}.recruiter_id = $?`, f.recruiterId);
    const jobs = await this.access.visibleJobIds(tx, scope);
    if (jobs !== null) add(`${alias}.job_id = ANY($?::uuid[])`, jobs);
    return where.join(' AND ');
  }

  private async scopeFor(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    const scope = await this.access.scope(tx, actor, workspaceId, slug);
    this.access.require(scope, slug, AccessLevel.READ);
    return scope;
  }

  // --- Recruiter dashboard ----------------------------------------------------------

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scopeFor(tx, actor, workspaceId, RECRUIT_SLUGS.dashboard);
      const jobs = await this.access.visibleJobIds(tx, scope);
      const jobClause = jobs === null ? '' : 'AND j.id = ANY($2::uuid[])';
      const appClause = jobs === null ? '' : 'AND a.job_id = ANY($2::uuid[])';
      const params = jobs === null ? [workspaceId] : [workspaceId, jobs];

      const [kpis] = await tx.query<Record<string, number | null>>(
        `SELECT
           (SELECT count(*)::int FROM ats_jobs j WHERE j.workspace_id = $1 AND j.deleted_at IS NULL AND j.status = 'published' ${jobClause}) AS "openJobs",
           (SELECT count(*)::int FROM ats_jobs j WHERE j.workspace_id = $1 AND j.deleted_at IS NULL AND j.status = 'draft' ${jobClause}) AS "draftJobs",
           (SELECT count(*)::int FROM ats_applications a WHERE a.workspace_id = $1 AND a.status = 'active' ${appClause}) AS "activeCandidates",
           (SELECT count(*)::int FROM ats_applications a WHERE a.workspace_id = $1 AND a.applied_at > now() - interval '7 days' ${appClause}) AS "newApplications7d",
           (SELECT count(*)::int FROM ats_applications a WHERE a.workspace_id = $1 AND a.applied_at BETWEEN now() - interval '14 days' AND now() - interval '7 days' ${appClause}) AS "newApplicationsPrev7d",
           (SELECT count(*)::int FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
             WHERE i.workspace_id = $1 AND i.status IN ('scheduled','in_progress') AND i.starts_at::date = current_date ${appClause}) AS "interviewsToday",
           (SELECT count(*)::int FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
             WHERE i.workspace_id = $1 AND i.status IN ('scheduled','in_progress') AND i.starts_at BETWEEN now() AND now() + interval '7 days' ${appClause}) AS "interviewsNext7d",
           (SELECT count(*)::int FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id
             WHERE o.workspace_id = $1 AND o.status IN ('pending_approval','approved','sent') ${appClause}) AS "offersOpen",
           (SELECT count(*)::int FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id
             WHERE o.workspace_id = $1 AND o.status = 'accepted' AND o.responded_at > now() - interval '30 days' ${appClause}) AS "offersAccepted30d",
           (SELECT count(*)::int FROM ats_applications a WHERE a.workspace_id = $1 AND a.status = 'hired' AND a.hired_at > now() - interval '30 days' ${appClause}) AS "hires30d",
           (SELECT round(avg(extract(epoch FROM a.hired_at - a.applied_at) / 86400)::numeric, 1)::float FROM ats_applications a
             WHERE a.workspace_id = $1 AND a.status = 'hired' AND a.hired_at > now() - interval '180 days' ${appClause}) AS "avgTimeToHireDays"`,
        params,
      );

      const pipeline = await tx.query<{ category: string; n: number }>(
        `SELECT s.category, count(*)::int AS n FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id
          WHERE a.workspace_id = $1 AND a.status = 'active' ${appClause} GROUP BY s.category`,
        params,
      );
      const byCategory = new Map(pipeline.map((p) => [p.category, p.n]));

      const upcoming = await tx.query(
        `SELECT i.id, i.title, i.type, i.format, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.status, i.application_id AS "applicationId",
                j.title AS "jobTitle", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName"
           FROM ats_interviews i
           JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_candidates c ON c.id = i.candidate_id
          WHERE i.workspace_id = $1 AND i.status IN ('scheduled','in_progress') AND i.starts_at > now() - interval '1 hour'
            AND (i.organizer_id = $2 OR EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.user_id = $2))
          ORDER BY i.starts_at LIMIT 8`,
        [workspaceId, actor.userId],
      );
      const [feedbackDue] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_interviews i
           JOIN ats_interview_participants p ON p.interview_id = i.id AND p.user_id = $2 AND p.role <> 'observer'
           LEFT JOIN ats_feedback f ON f.interview_id = i.id AND f.author_id = $2 AND f.status = 'submitted'
          WHERE i.workspace_id = $1 AND COALESCE(i.ends_at, i.starts_at) < now() AND i.status <> 'cancelled' AND f.id IS NULL`,
        [workspaceId, actor.userId],
      );
      const [approvalsDue] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_offer_approvals x JOIN ats_offers o ON o.id = x.offer_id
          WHERE o.workspace_id = $1 AND o.status = 'pending_approval' AND x.approver_id = $2 AND x.status = 'pending'`,
        [workspaceId, actor.userId],
      );
      const [toGrade] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_assessment_invites i JOIN ats_applications a ON a.id = i.application_id
          WHERE i.workspace_id = $1 AND i.status = 'submitted' ${appClause}`,
        params,
      );
      const stale = await tx.query(
        `SELECT a.id, trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle", s.name AS "stageName",
                s.sla_days AS "slaDays", floor(extract(epoch FROM now() - a.stage_changed_at) / 86400)::int AS "daysInStage"
           FROM ats_applications a
           JOIN ats_pipeline_stages s ON s.id = a.stage_id
           JOIN ats_jobs j ON j.id = a.job_id
           JOIN ats_candidates c ON c.id = a.candidate_id
          WHERE a.workspace_id = $1 AND a.status = 'active' AND s.sla_days IS NOT NULL
            AND a.stage_changed_at < now() - make_interval(days => s.sla_days) ${appClause}
          ORDER BY a.stage_changed_at LIMIT 10`,
        params,
      );
      const activity = await tx.query(
        `SELECT e.id, e.type, e.actor_name AS "actorName", e.actor_type AS "actorType", e.created_at AS "createdAt", e.data,
                e.application_id AS "applicationId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle"
           FROM ats_application_events e
           JOIN ats_applications a ON a.id = e.application_id
           JOIN ats_jobs j ON j.id = a.job_id
           JOIN ats_candidates c ON c.id = a.candidate_id
          WHERE e.workspace_id = $1 AND e.type NOT IN ('ai_match') ${appClause}
          ORDER BY e.created_at DESC LIMIT 15`,
        params,
      );
      const topJobs = await tx.query(
        `SELECT j.id, j.title, j.status, j.vacancies,
                count(a.id)::int AS applications,
                count(a.id) FILTER (WHERE a.applied_at > now() - interval '7 days')::int AS "new7d",
                count(a.id) FILTER (WHERE a.status = 'hired')::int AS hired
           FROM ats_jobs j LEFT JOIN ats_applications a ON a.job_id = j.id
          WHERE j.workspace_id = $1 AND j.deleted_at IS NULL AND j.status = 'published' ${jobClause}
          GROUP BY j.id ORDER BY "new7d" DESC, applications DESC LIMIT 6`,
        params,
      );
      const trend = await tx.query<{ day: string; n: number }>(
        `WITH daily AS (
           SELECT a.applied_at::date AS d, count(*)::int AS n FROM ats_applications a
            WHERE a.workspace_id = $1 AND a.applied_at >= current_date - 29 ${appClause} GROUP BY 1
         )
         SELECT to_char(g, 'YYYY-MM-DD') AS day, COALESCE(daily.n, 0)::int AS n
           FROM generate_series(current_date - 29, current_date, interval '1 day') g LEFT JOIN daily ON daily.d = g::date
          ORDER BY g`,
        params,
      );

      return {
        kpis,
        pipeline: FUNNEL.map((key) => ({ key, label: FUNNEL_LABEL[key], count: byCategory.get(key) ?? 0 })),
        upcomingInterviews: upcoming,
        todo: { feedbackDue: feedbackDue?.n ?? 0, approvalsDue: approvalsDue?.n ?? 0, assessmentsToGrade: toGrade?.n ?? 0, staleApplications: stale.length },
        stale,
        activity,
        topJobs,
        applicationsTrend: trend,
        canSeeAnalytics: this.access.can(scope, RECRUIT_SLUGS.analytics, AccessLevel.READ),
      };
    });
  }

  // --- Analytics ------------------------------------------------------------------------

  async analytics(actor: Actor, workspaceId: string, f: Filters) {
    return this.sql.read(async (tx) => {
      const scope = await this.scopeFor(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const params: unknown[] = [];
      const where = await this.appFilter(tx, scope, f, params);
      const { from, to } = this.range(f);

      const [totals] = await tx.query<{ total: number; active: number; hired: number; rejected: number; withdrawn: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'active')::int AS active, count(*) FILTER (WHERE status = 'hired')::int AS hired,
                count(*) FILTER (WHERE status = 'rejected')::int AS rejected, count(*) FILTER (WHERE status = 'withdrawn')::int AS withdrawn
           FROM ats_applications a WHERE ${where}`,
        params,
      );
      const funnelWithRates = await this.funnel(tx, where, params, totals?.total ?? 0);

      // "Shortlisted" means the application reached the shortlist or any later step, now or
      // before it was rejected; terminal stages sit last in the pipeline, so position alone
      // would count every rejection as shortlisted.
      const sources = await tx.query<{ source: string; applications: number; shortlisted: number; hired: number; avgMatch: number | null }>(
        `WITH apps AS (SELECT a.id, a.source, a.status, a.match_score, a.stage_id FROM ats_applications a WHERE ${where}),
              progressed AS (
                SELECT apps.id FROM apps JOIN ats_pipeline_stages s ON s.id = apps.stage_id WHERE s.category = ANY($${params.length + 1}::text[])
                UNION
                SELECT e.application_id FROM ats_application_events e JOIN ats_pipeline_stages s ON s.id = e.to_stage_id
                 WHERE s.category = ANY($${params.length + 1}::text[]) AND e.application_id IN (SELECT id FROM apps)
              )
         SELECT apps.source, count(*)::int AS applications, count(p.id)::int AS shortlisted,
                count(*) FILTER (WHERE apps.status = 'hired')::int AS hired, round(avg(apps.match_score), 1)::float AS "avgMatch"
           FROM apps LEFT JOIN progressed p ON p.id = apps.id
          GROUP BY apps.source ORDER BY applications DESC`,
        [...params, FUNNEL.slice(FUNNEL.indexOf('shortlisted'))],
      );

      const [tth] = await tx.query<{ avg: number | null; median: number | null; p90: number | null; n: number }>(
        `SELECT round(avg(d)::numeric, 1)::float AS avg, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d)::numeric, 1)::float AS median,
                round(percentile_cont(0.9) WITHIN GROUP (ORDER BY d)::numeric, 1)::float AS p90, count(*)::int AS n
           FROM (SELECT extract(epoch FROM a.hired_at - a.applied_at) / 86400 AS d FROM ats_applications a WHERE ${where} AND a.status = 'hired' AND a.hired_at IS NOT NULL) t`,
        params,
      );

      const stageTime = await tx.query<{ stageName: string; category: string; avgDays: number | null; transitions: number }>(
        `WITH apps AS (SELECT a.id FROM ats_applications a WHERE ${where}),
              moves AS (
                SELECT e.application_id, e.from_stage_id, e.created_at,
                       lag(e.created_at) OVER (PARTITION BY e.application_id ORDER BY e.created_at) AS prev_at,
                       a.applied_at
                  FROM ats_application_events e JOIN ats_applications a ON a.id = e.application_id
                 WHERE e.type IN ('stage_changed','rejected','hired') AND e.application_id IN (SELECT id FROM apps) AND e.from_stage_id IS NOT NULL
              )
         SELECT s.name AS "stageName", s.category, round(avg(extract(epoch FROM m.created_at - COALESCE(m.prev_at, m.applied_at)) / 86400)::numeric, 1)::float AS "avgDays",
                count(*)::int AS transitions
           FROM moves m JOIN ats_pipeline_stages s ON s.id = m.from_stage_id
          GROUP BY s.name, s.category, s.position ORDER BY min(s.position)`,
        params,
      );

      const series = await tx.query<{ week: string; applications: number; hired: number }>(
        `SELECT to_char(date_trunc('week', a.applied_at), 'YYYY-MM-DD') AS week, count(*)::int AS applications,
                count(*) FILTER (WHERE a.status = 'hired')::int AS hired
           FROM ats_applications a WHERE ${where} GROUP BY 1 ORDER BY 1`,
        params,
      );

      const jobParams: unknown[] = [];
      const jobWhere = await this.appFilter(tx, scope, f, jobParams);
      const jobs = await tx.query(
        `SELECT j.id, j.title, j.status, j.vacancies, d.name AS department,
                count(a.id)::int AS applications,
                count(a.id) FILTER (WHERE a.status = 'active')::int AS active,
                count(a.id) FILTER (WHERE a.status = 'hired')::int AS hired,
                count(a.id) FILTER (WHERE a.status = 'rejected')::int AS rejected,
                round(avg(a.match_score), 1)::float AS "avgMatch",
                round(avg(extract(epoch FROM a.hired_at - a.applied_at) / 86400) FILTER (WHERE a.status = 'hired')::numeric, 1)::float AS "avgTimeToHire",
                floor(extract(epoch FROM now() - j.published_at) / 86400)::int AS "daysOpen"
           FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id LEFT JOIN cfg_options d ON d.id = j.department_id
          WHERE ${jobWhere} GROUP BY j.id, d.name ORDER BY applications DESC LIMIT 100`,
        jobParams,
      );

      const ivParams: unknown[] = [];
      const ivWhere = await this.appFilter(tx, scope, { ...f, from: undefined, to: undefined }, ivParams, 'a', false);
      ivParams.push(from, to);
      const interviews = await tx.query<{ type: string; status: string; n: number }>(
        `SELECT i.type, i.status, count(*)::int AS n FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
          WHERE ${ivWhere} AND i.starts_at BETWEEN $${ivParams.length - 1} AND $${ivParams.length} GROUP BY i.type, i.status`,
        ivParams,
      );
      const [feedback] = await tx.query<{ submitted: number; avgHoursToSubmit: number | null }>(
        `SELECT count(*)::int AS submitted,
                round(avg(extract(epoch FROM f.submitted_at - COALESCE(i.ends_at, i.starts_at)) / 3600)::numeric, 1)::float AS "avgHoursToSubmit"
           FROM ats_feedback f JOIN ats_interviews i ON i.id = f.interview_id JOIN ats_applications a ON a.id = f.application_id
          WHERE ${ivWhere} AND f.status = 'submitted' AND f.submitted_at BETWEEN $${ivParams.length - 1} AND $${ivParams.length}`,
        ivParams,
      );

      const offers = await tx.query<{ status: string; n: number; avgSalary: number | null }>(
        `SELECT o.status, count(*)::int AS n, round(avg(o.base_salary), 0)::float AS "avgSalary"
           FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id
          WHERE ${ivWhere} AND o.created_at BETWEEN $${ivParams.length - 1} AND $${ivParams.length} GROUP BY o.status`,
        ivParams,
      );
      const offerMap = Object.fromEntries(offers.map((o) => [o.status, o.n]));
      const decided = (offerMap.accepted ?? 0) + (offerMap.declined ?? 0);

      const reasons = await tx.query<{ label: string; category: string; n: number }>(
        `SELECT r.label, r.category, count(*)::int AS n FROM ats_applications a JOIN ats_rejection_reasons r ON r.id = a.rejection_reason_id
          WHERE ${where} AND a.status = 'rejected' GROUP BY r.label, r.category ORDER BY n DESC LIMIT 12`,
        params,
      );

      const recParams: unknown[] = [];
      const recWhere = await this.appFilter(tx, scope, f, recParams);
      const recruiters = await tx.query(
        `SELECT u.id, trim(concat_ws(' ', u.first_name, u.last_name)) AS name,
                count(a.id)::int AS applications,
                count(a.id) FILTER (WHERE a.status = 'hired')::int AS hired,
                count(a.id) FILTER (WHERE a.status = 'active')::int AS active,
                (SELECT count(*)::int FROM ats_application_events e WHERE e.actor_id = u.id AND e.type = 'stage_changed'
                   AND e.workspace_id = $1 AND e.created_at > now() - interval '90 days') AS moves,
                round(avg(extract(epoch FROM a.hired_at - a.applied_at) / 86400) FILTER (WHERE a.status = 'hired')::numeric, 1)::float AS "avgTimeToHire"
           FROM ats_applications a JOIN core_users u ON u.id = a.recruiter_id
          WHERE ${recWhere} GROUP BY u.id ORDER BY hired DESC, applications DESC LIMIT 50`,
        recParams,
      );

      const assessments = await tx.query(
        `SELECT s.name, count(*)::int AS invited, count(*) FILTER (WHERE i.status IN ('submitted','graded'))::int AS completed,
                round(avg(i.score_pct), 1)::float AS "avgScore",
                round(100.0 * count(*) FILTER (WHERE i.score_pct >= s.pass_score_pct) / NULLIF(count(*) FILTER (WHERE i.score_pct IS NOT NULL), 0), 1)::float AS "passRate"
           FROM ats_assessment_invites i JOIN ats_assessments s ON s.id = i.assessment_id JOIN ats_applications a ON a.id = i.application_id
          WHERE ${ivWhere} AND i.created_at BETWEEN $${ivParams.length - 1} AND $${ivParams.length}
          GROUP BY s.id ORDER BY invited DESC LIMIT 20`,
        ivParams,
      );

      return {
        range: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) },
        totals,
        funnel: funnelWithRates,
        sources: sources.map((s) => ({ ...s, hireRate: s.applications ? round((s.hired / s.applications) * 100) : 0, shortlistRate: s.applications ? round((s.shortlisted / s.applications) * 100) : 0 })),
        timeToHire: tth,
        timeInStage: stageTime,
        series,
        jobs,
        interviews: {
          byTypeStatus: interviews,
          total: interviews.reduce((n, r) => n + r.n, 0),
          completed: interviews.filter((r) => r.status === 'completed').reduce((n, r) => n + r.n, 0),
          noShows: interviews.filter((r) => r.status === 'no_show').reduce((n, r) => n + r.n, 0),
          feedback,
        },
        offers: {
          byStatus: offers,
          acceptanceRate: decided ? round(((offerMap.accepted ?? 0) / decided) * 100) : null,
          sent: (offerMap.sent ?? 0) + decided + (offerMap.expired ?? 0),
        },
        rejectionReasons: reasons,
        recruiters,
        assessments,
      };
    });
  }

  /**
   * Cumulative stage funnel: an application that reached a later stage also passed every
   * earlier one. Shared by the overview and the drop-off report so both count alike.
   */
  private async funnel(tx: SqlExecutor, where: string, params: unknown[], total: number) {
    const reached = await tx.query<{ category: string; n: number }>(
      `WITH apps AS (SELECT a.id, a.stage_id FROM ats_applications a WHERE ${where}),
            reached AS (
              SELECT apps.id, s.category FROM apps JOIN ats_pipeline_stages s ON s.id = apps.stage_id
              UNION
              SELECT e.application_id, s.category FROM ats_application_events e JOIN ats_pipeline_stages s ON s.id = e.to_stage_id
               WHERE e.application_id IN (SELECT id FROM apps)
            )
       SELECT category, count(DISTINCT id)::int AS n FROM reached GROUP BY category`,
      params,
    );
    const reachedMap = new Map(reached.map((r) => [r.category, r.n]));
    const funnel = FUNNEL.map((key, i) => {
      const count = i === 0 ? total : FUNNEL.slice(i).reduce((max, k) => Math.max(max, reachedMap.get(k) ?? 0), 0);
      return { key, label: FUNNEL_LABEL[key] ?? key, count };
    });
    return funnel.map((step, i) => ({
      ...step,
      ofTotal: total ? round((step.count / total) * 100) : 0,
      fromPrevious: i === 0 ? 100 : (funnel[i - 1]?.count ?? 0) ? round((step.count / (funnel[i - 1]?.count ?? 1)) * 100) : 0,
    }));
  }

  /** Job-level filter (job, department, row-level visibility); the recruiter filter is per application. */
  private async jobFilter(tx: SqlExecutor, scope: RecruitScope, f: Filters): Promise<JobFilter> {
    const params: unknown[] = [scope.workspaceId];
    const where = ['j.workspace_id = $1', 'j.deleted_at IS NULL'];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      where.push(clause.replaceAll('$?', `$${params.length}`));
    };
    if (f.jobId) add('j.id = $?', f.jobId);
    if (f.departmentId) add('j.department_id = $?', f.departmentId);
    const jobs = await this.access.visibleJobIds(tx, scope);
    if (jobs !== null) add('j.id = ANY($?::uuid[])', jobs);
    return { where: where.join(' AND '), params };
  }

  // --- Team & process performance ------------------------------------------------------

  /**
   * Interviewer workload and calibration, hiring-manager performance, time to fill and
   * candidate drop-off, with the definition of every number (`METRIC_DEFINITIONS`).
   */
  async performance(actor: Actor, workspaceId: string, f: Filters) {
    return this.sql.read(async (tx) => {
      const scope = await this.scopeFor(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const range = this.range(f);
      const now = new Date();
      const undatedParams: unknown[] = [];
      const apps: AppFilter = { where: await this.appFilter(tx, scope, f, undatedParams, 'a', false), params: undatedParams };
      const datedParams: unknown[] = [];
      const datedWhere = await this.appFilter(tx, scope, f, datedParams);
      const jobs = await this.jobFilter(tx, scope, f);
      const [settings] = await tx.query<{ due: number | null }>(`SELECT feedback_due_hours AS due FROM ats_workspace_settings WHERE workspace_id = $1`, [workspaceId]);

      const outcomes = await q.interviewOutcomes(tx, apps, range);
      const workload = await q.interviewerWorkload(tx, apps, range, settings?.due ?? 24);
      const recommendations = await q.decidedRecommendations(tx, apps, range);
      const fillRows = await q.jobFills(tx, jobs);
      const offerRows = await q.offerOutcomes(tx, apps, range);
      const approvals = await q.approvalTurnaround(tx, apps, range);
      const exits = await q.stageExits(tx, { where: datedWhere, params: datedParams });
      const assessments = await q.assessmentFunnel(tx, apps, range);
      const [totals] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ats_applications a WHERE ${datedWhere}`, datedParams);
      const funnel = await this.funnel(tx, datedWhere, datedParams, totals?.total ?? 0);

      // Interviews
      const byStatus = Object.fromEntries(outcomes.map((o) => [o.status, o.n])) as Record<string, number>;
      const held = byStatus.completed ?? 0;
      const due = held + (byStatus.no_show ?? 0) + (byStatus.cancelled ?? 0);
      const interviews = {
        due,
        held,
        noShows: byStatus.no_show ?? 0,
        cancelled: byStatus.cancelled ?? 0,
        /** Start time passed but still marked scheduled or in progress: outcome never recorded. */
        unrecorded: (byStatus.scheduled ?? 0) + (byStatus.in_progress ?? 0),
        completionRate: percent(held, due),
        noShowRate: percent(byStatus.no_show ?? 0, due),
      };

      // Interviewers
      const recsByUser = new Map<string, DecidedRecommendationRow[]>();
      for (const r of recommendations) recsByUser.set(r.userId, [...(recsByUser.get(r.userId) ?? []), r]);
      const workloadByUser = new Map(workload.map((w) => [w.userId, w]));
      const interviewers = workload.map((w) => {
        const recs = recsByUser.get(w.userId) ?? [];
        return {
          ...w,
          feedbackRate: percent(w.feedbackSubmitted, w.completed),
          decidedSample: recs.filter((r) => r.recommendation !== 'hold').length,
          alignment: recommendationAlignment(recs),
        };
      });

      // Time to fill
      const inRange = (iso: string | null) => iso !== null && new Date(iso) >= range.from && new Date(iso) <= range.to;
      const fills = fillRows.map((row) => ({ ...jobFill(row, now), status: row.status, department: row.departmentName, hiringManagerId: row.hiringManagerId }));
      const filled = fills.filter((j) => inRange(j.filledAt));
      const open = fills.filter((j) => j.status === 'published' && j.remaining > 0);
      const fillDays = filled.map((j) => j.timeToFillDays).filter((d): d is number => d !== null);

      // Hiring managers
      const managerIds = [...new Set([...fills.map((j) => j.hiringManagerId), ...offerRows.map((o) => o.hiringManagerId)].filter((id): id is string => Boolean(id)))];
      const names = new Map((await q.userNames(tx, managerIds)).map((u) => [u.id, u.name]));
      const approvalsByUser = new Map(approvals.map((a) => [a.userId, a]));
      const hiringManagers = managerIds
        .map((id) => {
          const mine = fills.filter((j) => j.hiringManagerId === id);
          const mineFilled = mine.filter((j) => inRange(j.filledAt));
          const offers = offerRows.find((o) => o.hiringManagerId === id) ?? { accepted: 0, declined: 0, expired: 0 };
          const approval = approvalsByUser.get(id);
          const asInterviewer = workloadByUser.get(id);
          return {
            userId: id,
            name: names.get(id) ?? 'Unknown user',
            openJobs: mine.filter((j) => j.status === 'published').length,
            openVacancies: mine.filter((j) => j.status === 'published').reduce((n, j) => n + j.remaining, 0),
            filledJobs: mineFilled.length,
            avgTimeToFill: mean(mineFilled.map((j) => j.timeToFillDays).filter((d): d is number => d !== null)),
            offersAccepted: offers.accepted,
            offerAcceptance: percent(offers.accepted, offers.accepted + offers.declined + offers.expired),
            approvalsDecided: approval?.decided ?? 0,
            approvalsPending: approval?.pending ?? 0,
            avgApprovalHours: approval?.avgHours ?? null,
            interviewsHeld: asInterviewer?.completed ?? 0,
            avgFeedbackHours: asInterviewer?.avgHoursToSubmit ?? null,
            feedbackOverdue: asInterviewer?.feedbackOverdue ?? 0,
          };
        })
        .sort((a, b) => b.openVacancies - a.openVacancies || b.filledJobs - a.filledJobs || a.name.localeCompare(b.name));

      // Drop-off
      const offerTotals = offerRows.reduce((t, o) => ({ accepted: t.accepted + o.accepted, declined: t.declined + o.declined, expired: t.expired + o.expired }), { accepted: 0, declined: 0, expired: 0 });

      return {
        range: { from: range.from.toISOString().slice(0, 10), to: range.to.toISOString().slice(0, 10) },
        definitions: METRIC_DEFINITIONS,
        interviews,
        interviewers,
        hiringManagers,
        timeToFill: {
          avgDays: mean(fillDays),
          medianDays: median(fillDays),
          filledJobs: filled.length,
          openJobs: open.length,
          openVacancies: open.reduce((n, j) => n + j.remaining, 0),
          jobs: [...open.sort((a, b) => (b.daysOpen ?? 0) - (a.daysOpen ?? 0)), ...filled.sort((a, b) => (b.timeToFillDays ?? 0) - (a.timeToFillDays ?? 0))]
            .slice(0, 100)
            .map(({ hiringManagerId, ...j }) => ({ ...j, hiringManagerName: hiringManagerId ? (names.get(hiringManagerId) ?? null) : null })),
        },
        dropOff: {
          byStage: dropOffByStage(funnel, exits),
          withdrawn: exits.filter((e) => e.kind === 'withdrawn').reduce((n, e) => n + e.n, 0),
          assessments: { ...assessments, abandonRate: percent(assessments.abandoned, assessments.sent - assessments.open) },
          offers: { ...offerTotals, declineRate: percent(offerTotals.declined + offerTotals.expired, offerTotals.accepted + offerTotals.declined + offerTotals.expired) },
          noShowRate: interviews.noShowRate,
        },
      };
    });
  }

  // --- Export -------------------------------------------------------------------------------

  async export(actor: Actor, workspaceId: string, q: z.infer<typeof exportQuery>): Promise<{ body: Buffer | string; contentType: string; fileName: string }> {
    const { headers, rows, sheet } = await this.reportRows(actor, workspaceId, q);
    await this.sql.run((tx) =>
      audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'analytics', entityId: null, action: 'exported', data: { report: q.report, format: q.format, rows: rows.length } }),
    );
    return renderTabular(q.format, `recruiting-${q.report}`, [{ name: sheet, headers, rows }]);
  }

  private async reportRows(actor: Actor, workspaceId: string, q: z.infer<typeof exportQuery>): Promise<{ headers: string[]; rows: unknown[][]; sheet: string }> {
    if (q.report === 'applications') {
      const rows = await this.sql.read(async (tx) => {
        const scope = await this.scopeFor(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
        const params: unknown[] = [];
        const where = await this.appFilter(tx, scope, q, params);
        return tx.query<Record<string, unknown>>(
          `SELECT trim(concat_ws(' ', c.first_name, c.last_name)) AS candidate, c.email, j.title AS job, s.name AS stage, a.status, a.source,
                  a.match_score::float AS match, to_char(a.applied_at, 'YYYY-MM-DD') AS applied, to_char(a.stage_changed_at, 'YYYY-MM-DD') AS "stageSince",
                  trim(concat_ws(' ', u.first_name, u.last_name)) AS recruiter, r.label AS "rejectionReason", to_char(a.hired_at, 'YYYY-MM-DD') AS hired
             FROM ats_applications a
             JOIN ats_candidates c ON c.id = a.candidate_id
             JOIN ats_jobs j ON j.id = a.job_id
             JOIN ats_pipeline_stages s ON s.id = a.stage_id
             LEFT JOIN core_users u ON u.id = a.recruiter_id
             LEFT JOIN ats_rejection_reasons r ON r.id = a.rejection_reason_id
            WHERE ${where} ORDER BY a.applied_at DESC LIMIT 50000`,
          params,
        );
      });
      const headers = ['Candidate', 'Email', 'Job', 'Stage', 'Status', 'Source', 'Match %', 'Applied', 'In stage since', 'Recruiter', 'Rejection reason', 'Hired'];
      return { headers, sheet: 'Applications', rows: rows.map((r) => [r.candidate, r.email, r.job, r.stage, r.status, r.source, r.match, r.applied, r.stageSince, r.recruiter, r.rejectionReason, r.hired]) };
    }
    if (q.report === 'interviewers' || q.report === 'hiring_managers' || q.report === 'time_to_fill' || q.report === 'drop_off') {
      return performanceSheet(q.report, await this.performance(actor, workspaceId, q));
    }
    const data = await this.analytics(actor, workspaceId, q);
    switch (q.report) {
      case 'funnel':
        return { sheet: 'Funnel', headers: ['Stage', 'Candidates', '% of applicants', '% from previous'], rows: data.funnel.map((f) => [f.label, f.count, f.ofTotal, f.fromPrevious]) };
      case 'sources':
        return { sheet: 'Sources', headers: ['Source', 'Applications', 'Shortlisted', 'Hired', 'Shortlist %', 'Hire %', 'Avg match'], rows: data.sources.map((s) => [s.source, s.applications, s.shortlisted, s.hired, s.shortlistRate, s.hireRate, s.avgMatch]) };
      case 'jobs':
        return {
          sheet: 'Jobs',
          headers: ['Job', 'Department', 'Status', 'Vacancies', 'Applications', 'Active', 'Hired', 'Rejected', 'Avg match', 'Avg time to hire (days)', 'Days open'],
          rows: (data.jobs as Record<string, unknown>[]).map((j) => [j.title, j.department, j.status, j.vacancies, j.applications, j.active, j.hired, j.rejected, j.avgMatch, j.avgTimeToHire, j.daysOpen]),
        };
      case 'interviews':
        return { sheet: 'Interviews', headers: ['Type', 'Status', 'Count'], rows: data.interviews.byTypeStatus.map((i) => [i.type, i.status, i.n]) };
      case 'offers':
        return { sheet: 'Offers', headers: ['Status', 'Count', 'Avg base salary'], rows: data.offers.byStatus.map((o) => [o.status, o.n, o.avgSalary]) };
      case 'recruiters':
        return {
          sheet: 'Recruiters',
          headers: ['Recruiter', 'Applications', 'Active', 'Hired', 'Stage moves (90d)', 'Avg time to hire (days)'],
          rows: (data.recruiters as Record<string, unknown>[]).map((r) => [r.name, r.applications, r.active, r.hired, r.moves, r.avgTimeToHire]),
        };
      default:
        return { sheet: 'Report', headers: [], rows: [] };
    }
  }
}

type PerformanceReport = Awaited<ReturnType<RecruitAnalyticsService['performance']>>;

function performanceSheet(report: 'interviewers' | 'hiring_managers' | 'time_to_fill' | 'drop_off', data: PerformanceReport): { headers: string[]; rows: unknown[][]; sheet: string } {
  switch (report) {
    case 'interviewers':
      return {
        sheet: 'Interviewers',
        headers: ['Interviewer', 'Scheduled', 'Held', 'No-shows', 'Upcoming', 'Hours', 'Scorecards submitted', 'Pending', 'Overdue', 'Avg hours to submit',
          'Strong hire', 'Hire', 'Hold', 'Reject', 'Alignment %', 'Decided sample'],
        rows: data.interviewers.map((i) => [i.name, i.scheduled, i.completed, i.noShows, i.upcoming, i.hours, i.feedbackSubmitted, i.feedbackPending, i.feedbackOverdue,
          i.avgHoursToSubmit, i.strongHire, i.hire, i.hold, i.reject, i.alignment, i.decidedSample]),
      };
    case 'hiring_managers':
      return {
        sheet: 'Hiring managers',
        headers: ['Hiring manager', 'Open jobs', 'Open vacancies', 'Jobs filled', 'Avg time to fill (days)', 'Offers accepted', 'Offer acceptance %',
          'Approvals decided', 'Approvals pending', 'Avg approval hours', 'Interviews held', 'Avg feedback hours', 'Overdue scorecards'],
        rows: data.hiringManagers.map((m) => [m.name, m.openJobs, m.openVacancies, m.filledJobs, m.avgTimeToFill, m.offersAccepted, m.offerAcceptance,
          m.approvalsDecided, m.approvalsPending, m.avgApprovalHours, m.interviewsHeld, m.avgFeedbackHours, m.feedbackOverdue]),
      };
    case 'time_to_fill':
      return {
        sheet: 'Time to fill',
        headers: ['Job', 'Department', 'Hiring manager', 'Status', 'Vacancies', 'Filled', 'Remaining', 'Filled on', 'Time to fill (days)', 'Days open'],
        rows: data.timeToFill.jobs.map((j) => [j.title, j.department, j.hiringManagerName, j.status, j.vacancies, j.filledSeats, j.remaining, j.filledAt?.slice(0, 10) ?? null,
          j.timeToFillDays, j.daysOpen]),
      };
    case 'drop_off':
      return {
        sheet: 'Drop-off',
        headers: ['Stage', 'Reached', 'Withdrew', 'Withdraw %', 'Rejected', 'Reject %'],
        rows: data.dropOff.byStage.map((s) => [s.label, s.reached, s.withdrew, s.withdrawRate, s.rejected, s.rejectRate]),
      };
  }
}
