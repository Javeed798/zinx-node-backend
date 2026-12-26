import { randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { candidateFacingStatus, createApplication, hiringTeamIds, loadJob, staffPageUrl, upsertCandidate } from '../application-core.js';
import { audit, RECRUIT_SLUGS, recordEvent, userName } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { ApplyHook } from '../careers/portal.service.js';
import { loadPrograms } from './program-settings.js';
import type { bonusBody, referralBody, referralListQuery } from './programs.schemas.js';
import { Filters, pageOf } from './shared.js';

const S = RECRUIT_SLUGS.referrals;
const SELF = RECRUIT_SLUGS.myReferrals;

/** What a referrer may know about their referral: a coarse status, never notes, scores or feedback. */
const REFERRER_SELECT = `
  SELECT f.id, f.job_id AS "jobId", j.title AS "jobTitle", f.candidate_name AS "candidateName", f.candidate_email AS "candidateEmail",
         f.relationship, f.via, f.status AS "referralStatus", f.created_at AS "createdAt",
         a.status AS "applicationStatus", s.category AS "stageCategory",
         f.bonus_amount::float AS "bonusAmount", f.bonus_currency AS "bonusCurrency", f.bonus_status AS "bonusStatus",
         f.bonus_eligible_at AS "bonusEligibleAt", f.bonus_paid_at AS "bonusPaidAt"
    FROM ats_referrals f
    JOIN ats_jobs j ON j.id = f.job_id
    LEFT JOIN ats_applications a ON a.id = f.application_id
    LEFT JOIN ats_pipeline_stages s ON s.id = a.stage_id`;

type ReferrerRow = { applicationStatus: string | null; stageCategory: string | null; referralStatus: string; [key: string]: unknown };

function referrerView(row: ReferrerRow) {
  const { applicationStatus, stageCategory, ...rest } = row;
  const progress =
    row.referralStatus === 'duplicate'
      ? 'Already in our pipeline'
      : applicationStatus
        ? candidateFacingStatus(stageCategory ?? 'applied', applicationStatus)
        : 'Submitted';
  return { ...rest, progress, hired: applicationStatus === 'hired' };
}

function linkCode(): string {
  return randomBytes(9).toString('base64url');
}

/**
 * Employee referrals.
 *  - Employees refer through a form (we create the candidate and application) or share a personal
 *    link; applications arriving through `?ref=` are attributed to the link's owner.
 *  - Ownership: the first referral of a person within `ownershipDays` owns them; later referrals,
 *    or people already in an active process for that job, are recorded as duplicates (no bonus).
 *  - Bonus: pending at hire → eligible after the retention period while still employed → approved → paid.
 */
export class ReferralsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly frontendUrl: string,
  ) {}

  // --- Employee self-service -------------------------------------------------------------

  async mine(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, SELF);
      const rows = await tx.query<ReferrerRow>(`${REFERRER_SELECT} WHERE f.workspace_id = $1 AND f.referrer_id = $2 ORDER BY f.created_at DESC LIMIT 500`, [
        workspaceId,
        actor.userId,
      ]);
      const items = rows.map(referrerView);
      const links = await this.linksOf(tx, workspaceId, actor.userId);
      const programs = await loadPrograms(tx, workspaceId);
      return {
        items,
        links,
        stats: {
          total: items.length,
          inProcess: rows.filter((r) => r.applicationStatus === 'active').length,
          hired: items.filter((r) => r.hired).length,
          bonusEarned: rows.filter((r) => ['approved', 'paid'].includes(String(r.bonusStatus))).reduce((sum, r) => sum + Number(r.bonusAmount ?? 0), 0),
        },
        policy: { bonusAmount: programs.referrals.bonusAmount, bonusCurrency: programs.referrals.bonusCurrency, eligibleAfterDays: programs.referrals.eligibleAfterDays },
      };
    });
  }

  /** Open roles an employee can refer to (public and internal postings). */
  async openJobs(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, SELF);
      return tx.query(
        `SELECT j.id, j.title, j.locations, j.employment_type AS "employmentType", j.work_arrangement AS "workArrangement", d.name AS "departmentName",
                j.visibility, j.published_at AS "publishedAt"
           FROM ats_jobs j LEFT JOIN cfg_options d ON d.id = j.department_id
          WHERE j.workspace_id = $1 AND j.deleted_at IS NULL AND j.status = 'published' AND j.visibility IN ('public','internal')
            AND (j.closes_at IS NULL OR j.closes_at > now())
          ORDER BY j.published_at DESC NULLS LAST LIMIT 300`,
        [workspaceId],
      );
    });
  }

  async refer(actor: Actor, workspaceId: string, body: z.infer<typeof referralBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, SELF);
      this.access.require(scope, SELF, AccessLevel.WRITE, 'You cannot submit referrals');
      const job = await loadJob(tx, workspaceId, body.jobId);
      if (job.status !== 'published' || !['public', 'internal'].includes(String(job.visibility))) {
        throw new ConflictError('JOB_NOT_OPEN', 'This job is not open for referrals');
      }
      const email = body.email.trim().toLowerCase();
      const [self] = await tx.query(`SELECT 1 FROM core_users WHERE id = $1 AND lower(email) = $2`, [actor.userId, email]);
      if (self) throw new ValidationError({ email: 'You cannot refer yourself. Apply on the careers site instead.' });

      const programs = await loadPrograms(tx, workspaceId);
      const referrerName = await userName(tx, actor.userId);
      const duplicate = await this.findDuplicate(tx, workspaceId, job.id, email, programs.referrals.ownershipDays);
      const id = randomUUID();
      if (duplicate) {
        await tx.query(
          `INSERT INTO ats_referrals (id, workspace_id, referrer_id, job_id, candidate_id, application_id, candidate_name, candidate_email, candidate_phone,
                                      linkedin_url, relationship, note, via, status)
           VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,$10,$11,'form','duplicate')`,
          [id, workspaceId, actor.userId, job.id, duplicate.candidateId, body.name, email, body.phone ?? null, body.linkedinUrl ?? null, body.relationship ?? null, body.note ?? null],
        );
        await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'referral', entityId: id, action: 'duplicate', data: { reason: duplicate.reason } });
        return { id, duplicate: true, reason: duplicate.reason };
      }

      const [firstName, ...rest] = body.name.trim().split(/\s+/);
      const { id: candidateId } = await upsertCandidate(
        tx,
        workspaceId,
        {
          firstName: firstName ?? body.name,
          lastName: rest.join(' '),
          email,
          phone: body.phone ?? null,
          links: body.linkedinUrl ? { linkedin: body.linkedinUrl } : {},
          source: 'referral',
          sourceDetail: referrerName,
        },
        { createdBy: actor.userId },
      );
      const applicationId = await createApplication(tx, this.comms, {
        workspaceId,
        job,
        candidateId,
        accountId: null,
        actor: { type: 'user', id: actor.userId, name: referrerName },
        source: 'referral',
        notify: false,
      });
      await tx.query(
        `INSERT INTO ats_referrals (id, workspace_id, referrer_id, job_id, candidate_id, application_id, candidate_name, candidate_email, candidate_phone,
                                    linkedin_url, relationship, note, via, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'form','submitted')`,
        [id, workspaceId, actor.userId, job.id, candidateId, applicationId, body.name, email, body.phone ?? null, body.linkedinUrl ?? null, body.relationship ?? null, body.note ?? null],
      );
      await recordEvent(tx, {
        workspaceId,
        applicationId,
        candidateId,
        actor: { type: 'user', id: actor.userId, name: referrerName },
        type: 'referred',
        data: { referralId: id, relationship: body.relationship ?? null, note: body.note ?? null },
      });
      await this.comms.send(tx, {
        workspaceId,
        category: 'referral_received',
        applicationId,
        subject: `${referrerName} referred you for ${job.title}`,
        body:
          `Hi {{candidate.firstName}},\n\n${referrerName} thinks you would be a great fit for the {{job.title}} role at {{company.name}} and referred you.\n\n` +
          `Our recruiting team will review your profile and reach out about next steps. You can see the role here: ${this.frontendUrl}/careers/jobs/${job.id}\n\n{{recruiter.name}}`,
        inApp: null,
      });
      for (const userId of await hiringTeamIds(tx, job.id)) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId,
          title: `New referral for ${job.title}`,
          body: `${body.name}, referred by ${referrerName}`,
          kind: 'recruit.referral',
          actionUrl: staffPageUrl(scope.organizationId, workspaceId, `candidates/${candidateId}?application=${applicationId}`),
          actorId: actor.userId,
        });
      }
      return { id, duplicate: false, applicationId };
    });
  }

  async createLink(actor: Actor, workspaceId: string, jobId: string | null) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, SELF);
      this.access.require(scope, SELF, AccessLevel.WRITE, 'You cannot create referral links');
      if (jobId) {
        const [job] = await tx.query(`SELECT 1 FROM ats_jobs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND visibility = 'public'`, [jobId, workspaceId]);
        if (!job) throw new ValidationError({ jobId: 'Referral links can only point at public jobs' });
      }
      await tx.query(
        `INSERT INTO ats_referral_links (code, workspace_id, referrer_id, job_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (workspace_id, referrer_id, COALESCE(job_id, '00000000-0000-0000-0000-000000000000'::uuid)) DO NOTHING`,
        [linkCode(), workspaceId, actor.userId, jobId],
      );
      return { links: await this.linksOf(tx, workspaceId, actor.userId) };
    });
  }

  private async linksOf(tx: SqlExecutor, workspaceId: string, userId: string) {
    const rows = await tx.query<{ code: string; jobId: string | null; companySlug: string | null }>(
      `SELECT l.code, l.job_id AS "jobId", j.title AS "jobTitle", l.clicks, l.created_at AS "createdAt", cp.slug AS "companySlug",
              (SELECT count(*)::int FROM ats_referrals f WHERE f.referrer_id = l.referrer_id AND f.via = 'link' AND f.workspace_id = l.workspace_id
                 AND (l.job_id IS NULL OR f.job_id = l.job_id)) AS applications
         FROM ats_referral_links l
         LEFT JOIN ats_jobs j ON j.id = l.job_id
         LEFT JOIN ats_company_profiles cp ON cp.workspace_id = l.workspace_id
        WHERE l.workspace_id = $1 AND l.referrer_id = $2 ORDER BY l.created_at DESC`,
      [workspaceId, userId],
    );
    const root = this.frontendUrl.replace(/\/$/, '');
    return rows.map(({ companySlug, ...row }) => ({
      ...row,
      url: row.jobId ? `${root}/careers/jobs/${row.jobId}?ref=${row.code}` : `${root}/careers/companies/${companySlug ?? ''}?ref=${row.code}`,
    }));
  }

  /** A person already in an active process for this job, or referred by someone within the ownership window. */
  private async findDuplicate(tx: SqlExecutor, workspaceId: string, jobId: string, email: string, ownershipDays: number) {
    const [active] = await tx.query<{ candidateId: string }>(
      `SELECT c.id AS "candidateId" FROM ats_candidates c JOIN ats_applications a ON a.candidate_id = c.id
        WHERE c.workspace_id = $1 AND lower(c.email) = $2 AND c.deleted_at IS NULL AND a.job_id = $3 AND a.status IN ('active','hired') LIMIT 1`,
      [workspaceId, email, jobId],
    );
    if (active) return { candidateId: active.candidateId, reason: 'already_in_process' as const };
    const [owned] = await tx.query<{ candidateId: string | null }>(
      `SELECT candidate_id AS "candidateId" FROM ats_referrals
        WHERE workspace_id = $1 AND lower(candidate_email) = $2 AND status = 'submitted' AND created_at > now() - make_interval(days => $3::int) LIMIT 1`,
      [workspaceId, email, ownershipDays],
    );
    if (owned) return { candidateId: owned.candidateId, reason: 'already_referred' as const };
    return null;
  }

  // --- Careers-site attribution -------------------------------------------------------------

  /** Apply hook: an application that arrived through a referral link is credited to the link owner. */
  readonly applyHook: ApplyHook = async (tx, applied) => {
    const code = applied.body.referralCode;
    if (!code) return;
    const [link] = await tx.query<{ referrerId: string; jobId: string | null }>(
      `SELECT referrer_id AS "referrerId", job_id AS "jobId" FROM ats_referral_links WHERE code = $1 AND workspace_id = $2`,
      [code, applied.workspaceId],
    );
    if (!link || (link.jobId && link.jobId !== applied.jobId)) return;
    const [self] = await tx.query(`SELECT 1 FROM core_users WHERE id = $1 AND lower(email) = lower($2)`, [link.referrerId, applied.email]);
    if (self) return;
    const programs = await loadPrograms(tx, applied.workspaceId);
    const owned = await tx.query(
      `SELECT 1 FROM ats_referrals WHERE workspace_id = $1 AND lower(candidate_email) = lower($2) AND status = 'submitted'
          AND created_at > now() - make_interval(days => $3::int) LIMIT 1`,
      [applied.workspaceId, applied.email, programs.referrals.ownershipDays],
    );
    if (owned[0]) return;
    const [candidate] = await tx.query<{ name: string }>(`SELECT trim(concat_ws(' ', first_name, last_name)) AS name FROM ats_candidates WHERE id = $1`, [applied.candidateId]);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_referrals (id, workspace_id, referrer_id, job_id, candidate_id, application_id, candidate_name, candidate_email, via, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,lower($8),'link','submitted')`,
      [id, applied.workspaceId, link.referrerId, applied.jobId, applied.candidateId, applied.applicationId, candidate?.name ?? applied.email, applied.email],
    );
    await tx.query(`UPDATE ats_applications SET source = 'referral' WHERE id = $1`, [applied.applicationId]);
    await recordEvent(tx, {
      workspaceId: applied.workspaceId,
      applicationId: applied.applicationId,
      candidateId: applied.candidateId,
      actor: { type: 'system', id: null, name: 'Referral link' },
      type: 'referred',
      data: { referralId: id, via: 'link', referrerName: await userName(tx, link.referrerId) },
    });
  };

  /** Counted from the careers site when someone lands with `?ref=` (no personal data). */
  async countClick(code: string): Promise<void> {
    await this.sql.run((tx) => tx.query(`UPDATE ats_referral_links SET clicks = clicks + 1 WHERE code = $1`, [code]));
  }

  // --- Staff -----------------------------------------------------------------------------------

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof referralListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const f = new Filters(workspaceId);
      f.raw('f.workspace_id = $1');
      if (query.status === 'duplicate') f.raw(`f.status = 'duplicate'`);
      else if (query.status) f.add(`f.status = 'submitted' AND a.status = $?`, query.status);
      if (query.bonusStatus) f.add('f.bonus_status = $?', query.bonusStatus);
      if (query.referrerId) f.add('f.referrer_id = $?', query.referrerId);
      if (query.jobId) f.add('f.job_id = $?', query.jobId);
      if (query.q) f.add(`(f.candidate_name ILIKE $? OR f.candidate_email ILIKE $?)`, `%${query.q}%`);
      const jobs = await this.access.visibleJobIds(tx, scope);
      if (jobs) f.add('f.job_id = ANY($?::uuid[])', jobs);
      const { page, pageSize, limit, offset } = pageOf(query);
      const [count] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_referrals f LEFT JOIN ats_applications a ON a.id = f.application_id WHERE ${f.sql()}`,
        f.params,
      );
      const items = await tx.query(
        `SELECT f.id, f.referrer_id AS "referrerId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "referrerName",
                f.job_id AS "jobId", j.title AS "jobTitle", f.candidate_id AS "candidateId", f.application_id AS "applicationId",
                f.candidate_name AS "candidateName", f.candidate_email AS "candidateEmail", f.relationship, f.note, f.via, f.status,
                a.status AS "applicationStatus", s.name AS "stageName", s.category AS "stageCategory", a.hired_at AS "hiredAt",
                f.bonus_amount::float AS "bonusAmount", f.bonus_currency AS "bonusCurrency", f.bonus_status AS "bonusStatus",
                f.bonus_eligible_at AS "bonusEligibleAt", f.bonus_paid_at AS "bonusPaidAt", f.created_at AS "createdAt"
           FROM ats_referrals f
           JOIN core_users u ON u.id = f.referrer_id
           JOIN ats_jobs j ON j.id = f.job_id
           LEFT JOIN ats_applications a ON a.id = f.application_id
           LEFT JOIN ats_pipeline_stages s ON s.id = a.stage_id
          WHERE ${f.sql()} ORDER BY f.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
        f.params,
      );
      return { items, total: count?.n ?? 0, page, pageSize, canManageBonus: this.access.can(scope, S, AccessLevel.UPDATE) };
    });
  }

  /** Program health: volume, conversion against other sources, top referrers. */
  async stats(actor: Actor, workspaceId: string, days: number) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S);
      const [totals] = await tx.query<Record<string, number>>(
        `SELECT count(*)::int AS referrals,
                count(*) FILTER (WHERE f.status = 'duplicate')::int AS duplicates,
                count(*) FILTER (WHERE a.status = 'hired')::int AS hired,
                count(*) FILTER (WHERE a.status = 'active')::int AS "inProcess",
                COALESCE(sum(f.bonus_amount) FILTER (WHERE f.bonus_status = 'paid'), 0)::float AS "bonusPaid",
                COALESCE(sum(f.bonus_amount) FILTER (WHERE f.bonus_status IN ('pending','eligible','approved')), 0)::float AS "bonusOutstanding"
           FROM ats_referrals f LEFT JOIN ats_applications a ON a.id = f.application_id
          WHERE f.workspace_id = $1 AND f.created_at > now() - make_interval(days => $2::int)`,
        [workspaceId, days],
      );
      const conversion = await tx.query<{ source: string; applications: number; hired: number }>(
        `SELECT CASE WHEN source = 'referral' THEN 'referral' ELSE 'other' END AS source, count(*)::int AS applications,
                count(*) FILTER (WHERE status = 'hired')::int AS hired
           FROM ats_applications WHERE workspace_id = $1 AND applied_at > now() - make_interval(days => $2::int) GROUP BY 1`,
        [workspaceId, days],
      );
      const leaderboard = await tx.query(
        `SELECT f.referrer_id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name,
                count(*)::int AS referrals, count(*) FILTER (WHERE a.status = 'hired')::int AS hired
           FROM ats_referrals f JOIN core_users u ON u.id = f.referrer_id LEFT JOIN ats_applications a ON a.id = f.application_id
          WHERE f.workspace_id = $1 AND f.status = 'submitted' AND f.created_at > now() - make_interval(days => $2::int)
          GROUP BY 1, 2 ORDER BY hired DESC, referrals DESC LIMIT 10`,
        [workspaceId, days],
      );
      return {
        totals,
        conversion: conversion.map((c) => ({ ...c, hireRate: c.applications ? Math.round((c.hired / c.applications) * 1000) / 10 : 0 })),
        leaderboard,
      };
    });
  }

  async setBonus(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof bonusBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.access.require(scope, S, AccessLevel.UPDATE, 'Only recruiting managers can manage referral bonuses');
      const [row] = await tx.query<{ bonusStatus: string; referrerId: string; candidateName: string; status: string }>(
        `SELECT bonus_status AS "bonusStatus", referrer_id AS "referrerId", candidate_name AS "candidateName", status FROM ats_referrals
          WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!row) throw new NotFoundError('Referral', id);
      const allowed: Record<string, string[]> = {
        none: ['pending', 'forfeited'],
        pending: ['eligible', 'approved', 'forfeited'],
        eligible: ['approved', 'forfeited'],
        approved: ['paid', 'forfeited'],
        paid: [],
        forfeited: ['pending'],
      };
      if (row.status === 'duplicate') throw new ConflictError('REFERRAL_DUPLICATE', 'Duplicate referrals do not earn a bonus');
      if (!allowed[row.bonusStatus]?.includes(body.status)) throw new ConflictError('INVALID_STATUS', `A ${row.bonusStatus} bonus cannot become ${body.status}`);
      await tx.query(
        `UPDATE ats_referrals SET bonus_status = $2, bonus_amount = COALESCE($3, bonus_amount), bonus_currency = COALESCE($4, bonus_currency),
                bonus_decided_by = $5, bonus_paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE bonus_paid_at END, updated_at = now()
          WHERE id = $1`,
        [id, body.status, body.amount ?? null, body.currency ?? null, actor.userId],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'referral', entityId: id, action: `bonus_${body.status}`, data: { amount: body.amount ?? null } });
      if (['approved', 'paid'].includes(body.status)) {
        await this.notifier.notify(tx, {
          userId: row.referrerId,
          workspaceId,
          title: body.status === 'paid' ? `Your referral bonus for ${row.candidateName} was paid` : `Your referral bonus for ${row.candidateName} was approved`,
          kind: 'recruit.referral_bonus',
          actionUrl: this.access.pageUrl(scope, 'my-referrals'),
          actorId: actor.userId,
        });
      }
      return { id, bonusStatus: body.status };
    });
  }

  /**
   * Bonus clock: a referred hire starts a pending bonus; once the retention period passes and the
   * hire still stands, the bonus becomes eligible and HR is told.
   */
  async bonusTick(): Promise<{ pending: number; eligible: number }> {
    return this.sql.run(async (tx) => {
      const started = await tx.query<{ workspaceId: string }>(
        `UPDATE ats_referrals f
            SET bonus_status = 'pending',
                bonus_amount = COALESCE(f.bonus_amount, NULLIF(ws.programs #>> '{referrals,bonusAmount}', '')::numeric),
                bonus_currency = COALESCE(f.bonus_currency, ws.programs #>> '{referrals,bonusCurrency}', 'USD'),
                bonus_eligible_at = a.hired_at + make_interval(days => COALESCE((ws.programs #>> '{referrals,eligibleAfterDays}')::int, 90)),
                updated_at = now()
           FROM ats_applications a
           LEFT JOIN ats_workspace_settings ws ON ws.workspace_id = a.workspace_id
          WHERE a.id = f.application_id AND a.status = 'hired' AND a.hired_at IS NOT NULL AND f.status = 'submitted' AND f.bonus_status = 'none'
          RETURNING f.workspace_id AS "workspaceId"`,
      );
      const eligible = await tx.query<{ id: string; workspaceId: string; candidateName: string; referrerId: string }>(
        `UPDATE ats_referrals f SET bonus_status = 'eligible', updated_at = now()
           FROM ats_applications a
          WHERE a.id = f.application_id AND f.bonus_status = 'pending' AND f.bonus_eligible_at <= now() AND a.status = 'hired'
          RETURNING f.id, f.workspace_id AS "workspaceId", f.candidate_name AS "candidateName", f.referrer_id AS "referrerId"`,
      );
      await tx.query(
        `UPDATE ats_referrals f SET bonus_status = 'forfeited', updated_at = now()
           FROM ats_applications a
          WHERE a.id = f.application_id AND f.bonus_status = 'pending' AND a.status <> 'hired'`,
      );
      for (const row of eligible) {
        const [ws] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [row.workspaceId]);
        for (const userId of await this.notifier.hrRecipients(tx, row.workspaceId, S)) {
          await this.notifier.notify(tx, {
            userId,
            workspaceId: row.workspaceId,
            title: `Referral bonus ready for approval`,
            body: `${row.candidateName} passed the retention period.`,
            kind: 'recruit.referral_bonus',
            actionUrl: ws ? staffPageUrl(ws.organizationId, row.workspaceId, 'referrals?bonusStatus=eligible') : null,
          });
        }
      }
      return { pending: started.length, eligible: eligible.length };
    });
  }
}

