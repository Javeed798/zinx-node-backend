import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, json, RECRUIT_SLUGS, slugify } from '../common.js';
import type { ApplyHook } from '../careers/portal.service.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { MailTracking } from './mail-tracking.js';
import { loadPrograms } from './program-settings.js';
import type { careersTrackBody, sourceCostBody } from './programs.schemas.js';

const NO_JOB = '00000000-0000-0000-0000-000000000000';
const A = RECRUIT_SLUGS.analytics;

/** Normalises a channel name (utm_source, referrer host) to a short source key. */
export function sourceKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const host = raw.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]!.replace(/^www\./i, '');
  const known: [RegExp, string][] = [
    [/linkedin\./i, 'linkedin'],
    [/indeed\./i, 'indeed'],
    [/glassdoor\./i, 'glassdoor'],
    [/google\./i, 'google'],
    [/(facebook|fb)\./i, 'facebook'],
    [/(twitter|x)\.com$/i, 'twitter'],
    [/github\./i, 'github'],
  ];
  for (const [pattern, key] of known) if (pattern.test(host)) return key;
  const slug = slugify(raw.includes('.') ? host : raw, 40).replace(/-/g, '_');
  return slug === 'item' ? null : slug;
}

/**
 * Recruiting tracking: where applicants come from (first-touch attribution, spend per source),
 * how the careers site converts (anonymous daily counters, no IPs or cookies stored), how
 * candidates engage with email, and what each recruiter actually does.
 */
export class TrackingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly mail: MailTracking,
    private readonly referrals: { countClick(code: string): Promise<void> },
  ) {}

  /** Apply hook: keeps the first-touch context and counts the submission. Runs before referral attribution. */
  readonly applyHook: ApplyHook = async (tx, applied) => {
    const attribution = applied.body.attribution;
    if (attribution && Object.keys(attribution).length) {
      const derived = sourceKey(attribution.utmSource) ?? sourceKey(attribution.referrer);
      await tx.query(
        `UPDATE ats_applications SET attribution = $2::jsonb, source = CASE WHEN source = 'careers_site' AND $3::text IS NOT NULL THEN $3 ELSE source END WHERE id = $1`,
        [applied.applicationId, json({ ...attribution, channel: derived }), derived],
      );
    }
    if ((await loadPrograms(tx, applied.workspaceId)).tracking.careersAnalytics) {
      const [row] = await tx.query<{ source: string }>(`SELECT source FROM ats_applications WHERE id = $1`, [applied.applicationId]);
      await this.bump(tx, applied.workspaceId, applied.jobId, row?.source ?? 'careers_site', 'apply_submit');
    }
  };

  private async bump(tx: SqlExecutor, workspaceId: string, jobId: string | null, source: string, kind: string) {
    await tx.query(
      `INSERT INTO ats_careers_daily (workspace_id, day, job_id, source, kind, count) VALUES ($1, current_date, $2, $3, $4, 1)
       ON CONFLICT (workspace_id, day, job_id, source, kind) DO UPDATE SET count = ats_careers_daily.count + 1`,
      [workspaceId, jobId ?? NO_JOB, source.slice(0, 40), kind],
    );
  }

  /** Public beacon from the careers site. Unknown targets are ignored silently (no oracle). */
  async track(body: z.infer<typeof careersTrackBody>): Promise<void> {
    const target = await this.sql.read(async (tx) => {
      if (body.jobId) {
        const [job] = await tx.query<{ workspaceId: string }>(
          `SELECT workspace_id AS "workspaceId" FROM ats_jobs WHERE id = $1 AND deleted_at IS NULL AND status = 'published' AND visibility = 'public'`,
          [body.jobId],
        );
        return job ? { workspaceId: job.workspaceId, jobId: body.jobId } : null;
      }
      if (body.companySlug) {
        const [cp] = await tx.query<{ workspaceId: string }>(`SELECT workspace_id AS "workspaceId" FROM ats_company_profiles WHERE slug = $1 AND careers_enabled`, [body.companySlug]);
        return cp ? { workspaceId: cp.workspaceId, jobId: null } : null;
      }
      return null;
    });
    if (!target) return;
    await this.sql.run(async (tx) => {
      if (!(await loadPrograms(tx, target.workspaceId)).tracking.careersAnalytics) return;
      const source = sourceKey(body.utmSource) ?? sourceKey(body.referrer) ?? (body.ref ? 'referral' : 'direct');
      await this.bump(tx, target.workspaceId, target.jobId, source, body.kind);
    });
    if (body.ref && (body.kind === 'site_view' || body.kind === 'job_view')) await this.referrals.countClick(body.ref);
  }

  // --- Email engagement (public, signed) ----------------------------------------------------------

  async opened(token: string): Promise<void> {
    const id = this.mail.verifyOpen(token);
    if (!id) return;
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_communications SET open_count = open_count + 1, opened_at = COALESCE(opened_at, now()) WHERE id = $1 AND channel = 'email'`, [id]),
    );
  }

  /** Returns where to send the reader, or null for a forged/unknown link. */
  async clicked(communicationId: string, url: string, mac: string): Promise<string | null> {
    if (!this.mail.verifyClick(communicationId, url, mac)) return null;
    await this.sql.run(async (tx) => {
      const rows = await tx.query(
        `UPDATE ats_communications SET click_count = click_count + 1, clicked_at = COALESCE(clicked_at, now()),
                opened_at = COALESCE(opened_at, now()), open_count = GREATEST(open_count, 1)
          WHERE id = $1 RETURNING id`,
        [communicationId],
      );
      if (!rows[0]) return;
      await tx.query(
        `INSERT INTO ats_communication_clicks (communication_id, url, count) VALUES ($1, $2, 1)
         ON CONFLICT (communication_id, url) DO UPDATE SET count = ats_communication_clicks.count + 1, last_at = now()`,
        [communicationId, url.slice(0, 2000)],
      );
    });
    return url;
  }

  // --- Reports ---------------------------------------------------------------------------------------

  /** Source effectiveness: volume, conversion through the funnel, spend, cost per applicant and per hire. */
  async sources(actor: Actor, workspaceId: string, days: number) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, A);
      const rows = await tx.query<{ source: string; applications: number; screened: number; interviewed: number; offered: number; hired: number }>(
        `SELECT a.source,
                count(*)::int AS applications,
                count(*) FILTER (WHERE reached.cats && ARRAY['screening','review','shortlisted','assessment','interview','final','selected','offer','hired'])::int AS screened,
                count(*) FILTER (WHERE reached.cats && ARRAY['interview','final','selected','offer','hired'])::int AS interviewed,
                count(*) FILTER (WHERE reached.cats && ARRAY['offer','hired'])::int AS offered,
                count(*) FILTER (WHERE a.status = 'hired')::int AS hired
           FROM ats_applications a
           LEFT JOIN LATERAL (
             SELECT array_agg(DISTINCT s.category) || ARRAY[(SELECT category FROM ats_pipeline_stages WHERE id = a.stage_id)] AS cats
               FROM ats_application_events e JOIN ats_pipeline_stages s ON s.id = e.to_stage_id WHERE e.application_id = a.id
           ) reached ON true
          WHERE a.workspace_id = $1 AND a.applied_at > now() - make_interval(days => $2::int)
          GROUP BY a.source ORDER BY applications DESC`,
        [workspaceId, days],
      );
      const costs = await tx.query<{ source: string; amount: number; currency: string }>(
        `SELECT source, sum(amount)::float AS amount, max(currency) AS currency FROM ats_source_costs
          WHERE workspace_id = $1 AND month >= date_trunc('month', now() - make_interval(days => $2::int)) GROUP BY source`,
        [workspaceId, days],
      );
      const campaigns = await tx.query(
        `SELECT attribution->>'utmSource' AS "utmSource", attribution->>'utmMedium' AS "utmMedium", attribution->>'utmCampaign' AS "utmCampaign",
                count(*)::int AS applications, count(*) FILTER (WHERE status = 'hired')::int AS hired
           FROM ats_applications
          WHERE workspace_id = $1 AND applied_at > now() - make_interval(days => $2::int) AND attribution ? 'utmCampaign'
          GROUP BY 1, 2, 3 ORDER BY applications DESC LIMIT 50`,
        [workspaceId, days],
      );
      const items = rows.map((r) => {
        const spend = costs.find((c) => c.source === r.source);
        return {
          ...r,
          hireRate: r.applications ? Math.round((r.hired / r.applications) * 1000) / 10 : 0,
          spend: spend?.amount ?? null,
          currency: spend?.currency ?? null,
          costPerApplicant: spend && r.applications ? Math.round((spend.amount / r.applications) * 100) / 100 : null,
          costPerHire: spend && r.hired ? Math.round((spend.amount / r.hired) * 100) / 100 : null,
        };
      });
      const totalSpend = costs.reduce((s, c) => s + c.amount, 0);
      const totalHires = rows.reduce((s, r) => s + r.hired, 0);
      return { items, campaigns, totals: { spend: totalSpend, hires: totalHires, costPerHire: totalHires ? Math.round((totalSpend / totalHires) * 100) / 100 : null } };
    });
  }

  async careersFunnel(actor: Actor, workspaceId: string, days: number, jobId?: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, A);
      const params = [workspaceId, days, jobId ?? null];
      const where = `workspace_id = $1 AND day > current_date - $2::int AND ($3::uuid IS NULL OR job_id = $3)`;
      const totals = await tx.query<{ kind: string; n: number }>(`SELECT kind, sum(count)::int AS n FROM ats_careers_daily WHERE ${where} GROUP BY kind`, params);
      const daily = await tx.query(
        `SELECT day::text AS day, kind, sum(count)::int AS n FROM ats_careers_daily WHERE ${where} GROUP BY day, kind ORDER BY day`,
        params,
      );
      const bySource = await tx.query(
        `SELECT source,
                sum(count) FILTER (WHERE kind = 'job_view')::int AS "jobViews",
                sum(count) FILTER (WHERE kind = 'apply_start')::int AS "applyStarts",
                sum(count) FILTER (WHERE kind = 'apply_submit')::int AS "applySubmits"
           FROM ats_careers_daily WHERE ${where} GROUP BY source ORDER BY 2 DESC NULLS LAST LIMIT 30`,
        params,
      );
      const byJob = await tx.query(
        `SELECT d.job_id AS "jobId", j.title,
                sum(d.count) FILTER (WHERE d.kind = 'job_view')::int AS "jobViews",
                sum(d.count) FILTER (WHERE d.kind = 'apply_start')::int AS "applyStarts",
                sum(d.count) FILTER (WHERE d.kind = 'apply_submit')::int AS "applySubmits"
           FROM ats_careers_daily d JOIN ats_jobs j ON j.id = d.job_id
          WHERE d.workspace_id = $1 AND d.day > current_date - $2::int AND ($3::uuid IS NULL OR d.job_id = $3)
          GROUP BY 1, 2 ORDER BY 3 DESC NULLS LAST LIMIT 30`,
        params,
      );
      const t = Object.fromEntries(totals.map((r) => [r.kind, r.n])) as Record<string, number>;
      const pct = (a: number | undefined, b: number | undefined) => (a && b ? Math.round((b / a) * 1000) / 10 : null);
      return {
        totals: { siteViews: t.site_view ?? 0, jobViews: t.job_view ?? 0, applyStarts: t.apply_start ?? 0, applySubmits: t.apply_submit ?? 0 },
        conversion: { viewToStart: pct(t.job_view, t.apply_start), startToSubmit: pct(t.apply_start, t.apply_submit), viewToSubmit: pct(t.job_view, t.apply_submit) },
        daily,
        bySource,
        byJob,
      };
    });
  }

  async emailEngagement(actor: Actor, workspaceId: string, days: number) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, A);
      const byCategory = await tx.query<{ category: string; sent: number; opened: number; clicked: number }>(
        `SELECT COALESCE(category, 'manual') AS category, count(*)::int AS sent,
                count(*) FILTER (WHERE opened_at IS NOT NULL)::int AS opened, count(*) FILTER (WHERE clicked_at IS NOT NULL)::int AS clicked
           FROM ats_communications
          WHERE workspace_id = $1 AND channel = 'email' AND status = 'sent' AND created_at > now() - make_interval(days => $2::int)
          GROUP BY 1 ORDER BY sent DESC`,
        [workspaceId, days],
      );
      const links = await tx.query(
        `SELECT regexp_replace(k.url, '\\?.*$', '') AS url, sum(k.count)::int AS clicks, count(DISTINCT k.communication_id)::int AS messages
           FROM ats_communication_clicks k JOIN ats_communications m ON m.id = k.communication_id
          WHERE m.workspace_id = $1 AND m.created_at > now() - make_interval(days => $2::int)
          GROUP BY 1 ORDER BY clicks DESC LIMIT 20`,
        [workspaceId, days],
      );
      const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
      const sent = byCategory.reduce((s, c) => s + c.sent, 0);
      const opened = byCategory.reduce((s, c) => s + c.opened, 0);
      const clicked = byCategory.reduce((s, c) => s + c.clicked, 0);
      return {
        enabled: (await loadPrograms(tx, workspaceId)).tracking.emailEngagement,
        totals: { sent, opened, clicked, openRate: rate(opened, sent), clickRate: rate(clicked, sent), clickToOpen: rate(clicked, opened) },
        byCategory: byCategory.map((c) => ({ ...c, openRate: rate(c.opened, c.sent), clickRate: rate(c.clicked, c.sent) })),
        links,
      };
    });
  }

  /** Per-person activity from the application timeline, messages, interviews, feedback and offers. */
  async recruiterActivity(actor: Actor, workspaceId: string, days: number) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, A);
      this.access.require(scope, A, AccessLevel.UPDATE, 'Recruiter activity is limited to recruiting managers');
      const rows = await tx.query(
        `WITH w AS (SELECT now() - make_interval(days => $2::int) AS since),
         ev AS (
           SELECT e.actor_id AS user_id,
                  count(*) FILTER (WHERE e.type IN ('stage_changed','shortlisted'))::int AS moves,
                  count(*) FILTER (WHERE e.type = 'rejected')::int AS rejections,
                  count(*) FILTER (WHERE e.type = 'interview_scheduled')::int AS "interviewsScheduled",
                  count(*) FILTER (WHERE e.type = 'assessment_invited')::int AS "assessmentsSent",
                  count(*) FILTER (WHERE e.type = 'hired')::int AS hires,
                  count(DISTINCT e.application_id)::int AS "applicationsTouched",
                  max(e.created_at) AS "lastActiveAt"
             FROM ats_application_events e, w
            WHERE e.workspace_id = $1 AND e.actor_type = 'user' AND e.actor_id IS NOT NULL AND e.created_at > w.since
            GROUP BY 1),
         msg AS (
           SELECT sent_by AS user_id, count(*)::int AS messages FROM ats_communications, w
            WHERE workspace_id = $1 AND sent_by IS NOT NULL AND created_at > w.since GROUP BY 1),
         fb AS (
           SELECT author_id AS user_id, count(*)::int AS feedback FROM ats_feedback, w
            WHERE workspace_id = $1 AND status = 'submitted' AND submitted_at > w.since GROUP BY 1),
         nt AS (
           SELECT author_id AS user_id, count(*)::int AS notes FROM ats_notes, w
            WHERE workspace_id = $1 AND created_at > w.since AND deleted_at IS NULL GROUP BY 1),
         own AS (
           SELECT recruiter_id AS user_id, count(*)::int AS "activeOwned" FROM ats_applications
            WHERE workspace_id = $1 AND status = 'active' AND recruiter_id IS NOT NULL GROUP BY 1),
         sla AS (
           SELECT owner_id AS user_id, count(*) FILTER (WHERE resolved_at IS NULL)::int AS "openBreaches" FROM ats_sla_breaches
            WHERE workspace_id = $1 AND owner_id IS NOT NULL GROUP BY 1)
         SELECT u.id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name,
                COALESCE(ev.moves, 0) AS moves, COALESCE(ev.rejections, 0) AS rejections, COALESCE(ev."interviewsScheduled", 0) AS "interviewsScheduled",
                COALESCE(ev."assessmentsSent", 0) AS "assessmentsSent", COALESCE(ev.hires, 0) AS hires, COALESCE(ev."applicationsTouched", 0) AS "applicationsTouched",
                COALESCE(msg.messages, 0) AS messages, COALESCE(fb.feedback, 0) AS feedback, COALESCE(nt.notes, 0) AS notes,
                COALESCE(own."activeOwned", 0) AS "activeOwned", COALESCE(sla."openBreaches", 0) AS "openBreaches", ev."lastActiveAt"
           FROM core_users u
           LEFT JOIN ev ON ev.user_id = u.id LEFT JOIN msg ON msg.user_id = u.id LEFT JOIN fb ON fb.user_id = u.id
           LEFT JOIN nt ON nt.user_id = u.id LEFT JOIN own ON own.user_id = u.id LEFT JOIN sla ON sla.user_id = u.id
          WHERE COALESCE(ev.moves, 0) + COALESCE(ev.rejections, 0) + COALESCE(ev."interviewsScheduled", 0) + COALESCE(msg.messages, 0)
                + COALESCE(fb.feedback, 0) + COALESCE(nt.notes, 0) + COALESCE(own."activeOwned", 0) + COALESCE(ev.hires, 0) > 0
          ORDER BY COALESCE(ev."applicationsTouched", 0) DESC, name
          LIMIT 100`,
        [workspaceId, days],
      );
      const responsiveness = await tx.query(
        `SELECT a.recruiter_id AS "userId",
                round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (first_touch.at - a.applied_at)) / 3600)::numeric, 1)::float AS "medianHoursToFirstAction"
           FROM ats_applications a
           JOIN LATERAL (
             SELECT min(e.created_at) AS at FROM ats_application_events e
              WHERE e.application_id = a.id AND e.actor_type = 'user' AND e.type IN ('stage_changed','shortlisted','rejected','email','interview_scheduled','assessment_invited')
           ) first_touch ON first_touch.at IS NOT NULL
          WHERE a.workspace_id = $1 AND a.recruiter_id IS NOT NULL AND a.applied_at > now() - make_interval(days => $2::int)
          GROUP BY 1`,
        [workspaceId, days],
      );
      const speed = new Map(responsiveness.map((r) => [(r as { userId: string }).userId, (r as { medianHoursToFirstAction: number }).medianHoursToFirstAction]));
      return { items: rows.map((r) => ({ ...(r as Record<string, unknown>), medianHoursToFirstAction: speed.get((r as { userId: string }).userId) ?? null })) };
    });
  }

  // --- Source spend --------------------------------------------------------------------------------

  async costs(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, A);
      const items = await tx.query(
        `SELECT id, source, month::text AS month, amount::float AS amount, currency, note, created_at AS "createdAt"
           FROM ats_source_costs WHERE workspace_id = $1 ORDER BY month DESC, source LIMIT 500`,
        [workspaceId],
      );
      return { items, canEdit: this.access.can(scope, A, AccessLevel.UPDATE) || this.access.can(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE) };
    });
  }

  async saveCost(actor: Actor, workspaceId: string, body: z.infer<typeof sourceCostBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, A);
      if (!this.access.can(scope, A, AccessLevel.UPDATE)) this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot record recruiting spend');
      const month = `${body.month.slice(0, 7)}-01`;
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO ats_source_costs (id, workspace_id, source, month, amount, currency, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (workspace_id, source, month) DO UPDATE SET amount = $5, currency = $6, note = $7
         RETURNING id`,
        [randomUUID(), workspaceId, body.source, month, body.amount, body.currency, body.note ?? null, actor.userId],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'source_cost', entityId: row!.id, action: 'saved', data: { source: body.source, month } });
      return { id: row!.id };
    });
  }

  async deleteCost(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, A);
      if (!this.access.can(scope, A, AccessLevel.UPDATE)) this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot record recruiting spend');
      const rows = await tx.query(`DELETE FROM ats_source_costs WHERE id = $1 AND workspace_id = $2 RETURNING id`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Source cost', id);
      return { id };
    });
  }
}
