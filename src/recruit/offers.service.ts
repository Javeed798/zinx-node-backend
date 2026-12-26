import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../common/logger.js';
import { optionalPage, pageMeta } from '../http/page.js';
import { createEmployeeBodySchema } from '../dtos/people/employee.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { EmployeeService } from '../services/people/employee.service.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import type { Actor } from '../types/actor.js';
import { hiringTeamIds, staffPageUrl } from './application-core.js';
import { type ActorRef, audit, escapeHtml, hashToken, json, RECRUIT_SLUGS, randomToken, recordEvent, userName } from './common.js';
import type { RecruitComms } from './comms.service.js';
import { allowedOfferActions, assertOffer, canOffer, currentApprovalStep, isOfferExpired, OPEN_OFFER_STATUSES } from './domain/offer-lifecycle.js';
import type { RecruitAccess } from './recruit-access.js';
import type { decisionBody, hireBody, offerBody, offerPatchBody } from './schemas.js';

type OfferRow = {
  id: string;
  workspaceId: string;
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  version: number;
  parentOfferId: string | null;
  status: string;
  jobTitle: string;
  designationId: string | null;
  designationName: string | null;
  departmentId: string | null;
  departmentName: string | null;
  reportingManagerId: string | null;
  reportingManagerName: string | null;
  employmentType: string;
  workLocation: string | null;
  joiningDate: string;
  baseSalary: number;
  currency: string;
  payFrequency: string;
  bonus: number | null;
  equity: string | null;
  benefits: string | null;
  components: { label: string; amount: number; frequency: string }[];
  letterHtml: string | null;
  expiresAt: string | null;
  sentAt: string | null;
  respondedAt: string | null;
  declineReason: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  candidateName: string;
  candidateFirstName: string;
  candidateEmail: string;
  candidateAccountId: string | null;
  jobPostingTitle: string;
  companyName: string | null;
  companyLogo: string | null;
  applicationStatus: string;
};

export const OFFER_SELECT = `
  SELECT o.id, o.workspace_id AS "workspaceId", j.organization_id AS "organizationId", o.application_id AS "applicationId",
         o.candidate_id AS "candidateId", o.job_id AS "jobId", o.version, o.parent_offer_id AS "parentOfferId", o.status,
         o.job_title AS "jobTitle", o.designation_id AS "designationId", dsg.name AS "designationName",
         o.department_id AS "departmentId", dep.name AS "departmentName", o.reporting_manager_id AS "reportingManagerId",
         trim(concat_ws(' ', rm.first_name, rm.last_name)) AS "reportingManagerName",
         o.employment_type AS "employmentType", o.work_location AS "workLocation", to_char(o.joining_date, 'YYYY-MM-DD') AS "joiningDate",
         o.base_salary::float AS "baseSalary", o.currency, o.pay_frequency AS "payFrequency", o.bonus::float AS bonus, o.equity, o.benefits,
         o.components, o.letter_html AS "letterHtml", to_char(o.expires_at, 'YYYY-MM-DD') AS "expiresAt", o.sent_at AS "sentAt",
         o.responded_at AS "respondedAt", o.decline_reason AS "declineReason", o.created_by AS "createdBy",
         trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
         trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.first_name AS "candidateFirstName", c.email AS "candidateEmail",
         c.account_id AS "candidateAccountId", j.title AS "jobPostingTitle", cp.name AS "companyName", cp.logo_url AS "companyLogo",
         a.status AS "applicationStatus"
    FROM ats_offers o
    JOIN ats_jobs j ON j.id = o.job_id
    JOIN ats_applications a ON a.id = o.application_id
    JOIN ats_candidates c ON c.id = o.candidate_id
    JOIN core_users cu ON cu.id = o.created_by
    LEFT JOIN ats_company_profiles cp ON cp.workspace_id = o.workspace_id
    LEFT JOIN cfg_options dsg ON dsg.id = o.designation_id
    LEFT JOIN cfg_options dep ON dep.id = o.department_id
    LEFT JOIN peo_employees rm ON rm.id = o.reporting_manager_id`;

export type OfferRef = { token: string } | { offerId: string; accountId: string };


function money(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString('en-US')}`;
  }
}

const PER = { hour: 'per hour', month: 'per month', year: 'per year' } as Record<string, string>;
const EMPLOYMENT = { full_time: 'full-time', part_time: 'part-time', contract: 'contract', intern: 'internship' } as Record<string, string>;

/** Default letter used when the recruiter doesn't paste their own. */
export function defaultOfferLetter(o: OfferRow, signerName: string): string {
  const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const joining = new Date(`${o.joiningDate}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const rows: [string, string][] = [
    ['Position', o.jobTitle],
    ...(o.departmentName ? ([['Department', o.departmentName]] as [string, string][]) : []),
    ...(o.reportingManagerName ? ([['Reporting to', o.reportingManagerName]] as [string, string][]) : []),
    ['Employment type', EMPLOYMENT[o.employmentType] ?? o.employmentType],
    ...(o.workLocation ? ([['Location', o.workLocation]] as [string, string][]) : []),
    ['Start date', joining],
    ['Base compensation', `${money(o.baseSalary, o.currency)} ${PER[o.payFrequency] ?? ''}`],
    ...(o.bonus ? ([['Bonus', money(o.bonus, o.currency)]] as [string, string][]) : []),
    ...(o.equity ? ([['Equity', o.equity]] as [string, string][]) : []),
    ...o.components.map((c) => [c.label, `${money(c.amount, o.currency)} ${PER[c.frequency] ?? c.frequency}`] as [string, string]),
  ];
  const company = escapeHtml(o.companyName ?? 'our company');
  return `<article class="offer-letter">
<p>${escapeHtml(date)}</p>
<p>Dear ${escapeHtml(o.candidateFirstName || o.candidateName)},</p>
<p>On behalf of ${company}, I am delighted to offer you the position of <strong>${escapeHtml(o.jobTitle)}</strong>. We were impressed by your background and believe you will make a great addition to the team.</p>
<table>${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</table>
${o.benefits ? `<h3>Benefits</h3><p>${escapeHtml(o.benefits).replace(/\n/g, '<br/>')}</p>` : ''}
<p>This offer is contingent on standard pre-employment checks.${o.expiresAt ? ` Please respond by <strong>${escapeHtml(new Date(`${o.expiresAt}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }))}</strong>.` : ''}</p>
<p>We look forward to welcoming you aboard.</p>
<p>Sincerely,<br/>${escapeHtml(signerName)}<br/>${company}</p>
</article>`;
}

export class OffersService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly employees: EmployeeService,
    private readonly logger: Logger,
  ) {}

  private async load(tx: SqlExecutor, where: string, params: unknown[], lock = false): Promise<OfferRow | null> {
    if (lock) await tx.query(`SELECT o.id FROM ats_offers o WHERE ${where} FOR UPDATE`, params);
    const [row] = await tx.query<OfferRow>(`${OFFER_SELECT} WHERE ${where}`, params);
    return row ?? null;
  }

  private async staffOffer(tx: SqlExecutor, actor: Actor, workspaceId: string, id: string, level: number, lock = false) {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.offers);
    this.access.require(scope, RECRUIT_SLUGS.offers, level);
    const offer = await this.load(tx, 'o.id = $1 AND o.workspace_id = $2', [id, workspaceId], lock);
    if (!offer) throw new NotFoundError('Offer', id);
    await this.access.requireApplication(tx, scope, offer.applicationId);
    return { scope, offer };
  }

  private async approvals(tx: SqlExecutor, offerId: string) {
    return tx.query<{ id: string; approverId: string; approverName: string; step: number; status: string; comment: string | null; decidedAt: string | null }>(
      `SELECT a.id, a.approver_id AS "approverId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "approverName", a.step, a.status, a.comment, a.decided_at AS "decidedAt"
         FROM ats_offer_approvals a JOIN core_users u ON u.id = a.approver_id WHERE a.offer_id = $1 ORDER BY a.step, u.first_name`,
      [offerId],
    );
  }

  private by(tx: SqlExecutor, actor: Actor): Promise<ActorRef> {
    return userName(tx, actor.userId).then((name) => ({ type: 'user' as const, id: actor.userId, name }));
  }

  private offerUrl(o: Pick<OfferRow, 'organizationId' | 'workspaceId' | 'id'>) {
    return staffPageUrl(o.organizationId, o.workspaceId, `offers/${o.id}`);
  }

  // --- Staff ----------------------------------------------------------------------

  async list(actor: Actor, workspaceId: string, query: { status?: string; jobId?: string; applicationId?: string; q?: string; awaitingMe?: boolean; page?: number; pageSize?: number }) {
    const paging = optionalPage(query);
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.offers);
      const where = ['o.workspace_id = $1'];
      const params: unknown[] = [workspaceId];
      const add = (clause: string, value: unknown) => {
        params.push(value);
        where.push(clause.replaceAll('$?', `$${params.length}`));
      };
      if (query.status) add('o.status = $?', query.status);
      else if (paging) where.push(`o.status <> 'superseded'`);
      if (query.jobId) add('o.job_id = $?', query.jobId);
      if (query.applicationId) add('o.application_id = $?', query.applicationId);
      if (query.q) add(`(c.first_name || ' ' || c.last_name ILIKE $? OR o.job_title ILIKE $?)`, `%${query.q}%`);
      if (query.awaitingMe) add(`EXISTS (SELECT 1 FROM ats_offer_approvals x WHERE x.offer_id = o.id AND x.approver_id = $? AND x.status = 'pending') AND o.status = 'pending_approval'`, actor.userId);
      const jobs = await this.access.visibleJobIds(tx, scope);
      if (jobs !== null && !query.awaitingMe) add('o.job_id = ANY($?::uuid[])', jobs);
      const rows = await tx.query<OfferRow>(
        `${OFFER_SELECT} WHERE ${where.join(' AND ')} ORDER BY o.updated_at DESC, o.id DESC LIMIT ${paging?.limit ?? 300} OFFSET ${paging?.offset ?? 0}`,
        params,
      );
      const total = paging
        ? ((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_offers o
              JOIN ats_jobs j ON j.id = o.job_id
              JOIN ats_applications a ON a.id = o.application_id
              JOIN ats_candidates c ON c.id = o.candidate_id
              JOIN core_users cu ON cu.id = o.created_by
              WHERE ${where.join(' AND ')}`, params))[0]?.n ?? 0)
        : rows.length;
      const counts = await tx.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM ats_offers WHERE workspace_id = $1 GROUP BY status`, [workspaceId]);
      return {
        items: rows.map(({ letterHtml: _letter, ...r }) => r),
        ...pageMeta(paging, total),
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        canCreate: this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.WRITE),
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const { scope, offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.READ);
      const approvals = await this.approvals(tx, id);
      const versions = await tx.query<{ id: string; version: number; status: string }>(
        `SELECT id, version, status, base_salary::float AS "baseSalary", currency, created_at AS "createdAt" FROM ats_offers WHERE application_id = $1 ORDER BY version DESC`,
        [offer.applicationId],
      );
      const [hire] = await tx.query<{ employeeId: string; hiredAt: string }>(`SELECT employee_id AS "employeeId", hired_at AS "hiredAt" FROM ats_hires WHERE application_id = $1`, [offer.applicationId]);
      const currentStep = currentApprovalStep(approvals);
      return {
        ...offer,
        approvals,
        versions,
        hire: hire ?? null,
        permissions: {
          edit: canOffer('edit', offer.status) && this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.WRITE),
          revise: canOffer('revise', offer.status) && versions[0]?.id === offer.id && this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.WRITE),
          decide: canOffer('approve', offer.status) && approvals.some((a) => a.status === 'pending' && a.step === currentStep && a.approverId === actor.userId),
          send: canOffer('send', offer.status) && this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.WRITE),
          withdraw: canOffer('withdraw', offer.status) && this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.UPDATE),
          hire: canOffer('hire', offer.status) && !hire && this.access.can(scope, RECRUIT_SLUGS.offers, AccessLevel.UPDATE),
        },
        actions: allowedOfferActions(offer.status),
      };
    });
  }

  private async assertRefs(tx: SqlExecutor, workspaceId: string, body: Partial<z.infer<typeof offerBody>>) {
    if (body.reportingManagerId) {
      const [m] = await tx.query(`SELECT 1 FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.reportingManagerId, workspaceId]);
      if (!m) throw new ValidationError({ reportingManagerId: 'Unknown employee' });
    }
    for (const [field, id] of [['designationId', body.designationId], ['departmentId', body.departmentId]] as const) {
      if (!id) continue;
      const [o] = await tx.query(`SELECT 1 FROM cfg_options WHERE id = $1`, [id]);
      if (!o) throw new ValidationError({ [field]: 'Unknown option' });
    }
    if (body.approverIds?.length) {
      const found = await tx.query<{ userId: string }>(
        `SELECT user_id AS "userId" FROM core_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, body.approverIds],
      );
      if (found.length !== new Set(body.approverIds).size) throw new ValidationError({ approverIds: 'Approvers must be workspace members' });
    }
    if (body.expiresAt && body.joiningDate && body.expiresAt > body.joiningDate) throw new ValidationError({ expiresAt: 'The offer must expire before the start date' });
  }

  private async writeApprovals(tx: SqlExecutor, offerId: string, approverIds: string[]) {
    await tx.query(`DELETE FROM ats_offer_approvals WHERE offer_id = $1`, [offerId]);
    const unique = [...new Set(approverIds)];
    for (const [i, approverId] of unique.entries()) {
      await tx.query(`INSERT INTO ats_offer_approvals (id, offer_id, approver_id, step) VALUES ($1,$2,$3,$4)`, [randomUUID(), offerId, approverId, i + 1]);
    }
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof offerBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.offers);
      this.access.require(scope, RECRUIT_SLUGS.offers, AccessLevel.WRITE, 'You cannot create offers');
      const app = await this.access.requireApplication(tx, scope, body.applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'This application is not active');
      await this.assertRefs(tx, workspaceId, body);
      const [open] = await tx.query<{ id: string; status: string; version: number }>(
        `SELECT id, status, version FROM ats_offers WHERE application_id = $1 AND status = ANY($2::text[]) ORDER BY version DESC LIMIT 1`,
        [body.applicationId, OPEN_OFFER_STATUSES],
      );
      if (open) assertOffer('revise', open.status, { offerId: open.id });
      const [latest] = await tx.query<{ id: string; version: number }>(`SELECT id, version FROM ats_offers WHERE application_id = $1 ORDER BY version DESC LIMIT 1`, [body.applicationId]);
      if (open?.status === 'sent') await tx.query(`UPDATE ats_offers SET status = 'superseded', response_token_hash = NULL, updated_at = now() WHERE id = $1`, [open.id]);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_offers
           (id, workspace_id, application_id, candidate_id, job_id, version, parent_offer_id, status, job_title, designation_id, department_id,
            reporting_manager_id, employment_type, work_location, joining_date, base_salary, currency, pay_frequency, bonus, equity, benefits,
            components, letter_html, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
        [
          id, workspaceId, body.applicationId, app.candidateId, app.jobId, (latest?.version ?? 0) + 1, latest?.id ?? null, body.jobTitle,
          body.designationId ?? null, body.departmentId ?? null, body.reportingManagerId ?? null, body.employmentType, body.workLocation ?? null,
          body.joiningDate, body.baseSalary, body.currency, body.payFrequency, body.bonus ?? null, body.equity ?? null, body.benefits ?? null,
          json(body.components), body.letterHtml ?? null, body.expiresAt ?? null, actor.userId,
        ],
      );
      await this.writeApprovals(tx, id, body.approverIds);
      await recordEvent(tx, {
        workspaceId,
        applicationId: body.applicationId,
        candidateId: app.candidateId,
        actor: await this.by(tx, actor),
        type: 'offer_created',
        data: { offerId: id, version: (latest?.version ?? 0) + 1, baseSalary: body.baseSalary, currency: body.currency },
      });
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof offerPatchBody>) {
    return this.sql.run(async (tx) => {
      const { offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.WRITE, true);
      assertOffer('edit', offer.status);
      await this.assertRefs(tx, workspaceId, { ...body, joiningDate: body.joiningDate ?? offer.joiningDate });
      const map: Record<string, string> = {
        jobTitle: 'job_title', designationId: 'designation_id', departmentId: 'department_id', reportingManagerId: 'reporting_manager_id',
        employmentType: 'employment_type', workLocation: 'work_location', joiningDate: 'joining_date', baseSalary: 'base_salary', currency: 'currency',
        payFrequency: 'pay_frequency', bonus: 'bonus', equity: 'equity', benefits: 'benefits', components: 'components', letterHtml: 'letter_html', expiresAt: 'expires_at',
      };
      const sets: string[] = [];
      const params: unknown[] = [id];
      for (const [key, column] of Object.entries(map)) {
        const value = (body as Record<string, unknown>)[key];
        if (value === undefined) continue;
        params.push(key === 'components' ? json(value) : value);
        sets.push(`${column} = $${params.length}`);
      }
      if (offer.status === 'rejected') sets.push(`status = 'draft'`);
      if (sets.length) await tx.query(`UPDATE ats_offers SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
      if (body.approverIds) await this.writeApprovals(tx, id, body.approverIds);
      else if (offer.status === 'rejected') await tx.query(`UPDATE ats_offer_approvals SET status = 'pending', comment = NULL, decided_at = NULL WHERE offer_id = $1`, [id]);
      return { ok: true };
    });
  }

  /** Renders the letter (stored or default) so the UI can preview/print it. */
  async letter(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const { offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.READ);
      return { html: offer.letterHtml ?? defaultOfferLetter(offer, offer.createdByName), generated: !offer.letterHtml };
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const { offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.WRITE, true);
      assertOffer('submit', offer.status);
      const approvals = await this.approvals(tx, id);
      const [settings] = await tx.query<{ required: boolean }>(`SELECT offer_approval_required AS required FROM ats_workspace_settings WHERE workspace_id = $1`, [workspaceId]);
      const by = await this.by(tx, actor);
      if (!approvals.length) {
        if (settings?.required ?? true) throw new ValidationError({ approverIds: 'Add at least one approver' });
        await tx.query(`UPDATE ats_offers SET status = 'approved', updated_at = now() WHERE id = $1`, [id]);
        await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: by, type: 'offer_approved', data: { offerId: id, automatic: true } });
        return { status: 'approved' };
      }
      await tx.query(`UPDATE ats_offers SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
      await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: by, type: 'offer_submitted', data: { offerId: id } });
      const first = approvals.filter((a) => a.step === approvals[0]?.step).map((a) => a.approverId);
      await this.notifier.notifyMany(tx, first, {
        workspaceId,
        title: `Offer approval needed: ${offer.candidateName}`,
        body: `${offer.jobTitle} · ${money(offer.baseSalary, offer.currency)} ${PER[offer.payFrequency] ?? ''}`,
        kind: 'recruit.offer_approval',
        actionUrl: this.offerUrl(offer),
        actorId: actor.userId,
      });
      return { status: 'pending_approval' };
    });
  }

  async decide(actor: Actor, workspaceId: string, id: string, decision: 'approve' | 'reject', body: z.infer<typeof decisionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.offers);
      const offer = await this.load(tx, 'o.id = $1 AND o.workspace_id = $2', [id, workspaceId], true);
      if (!offer) throw new NotFoundError('Offer', id);
      assertOffer(decision, offer.status);
      const approvals = await this.approvals(tx, id);
      const pending = approvals.filter((a) => a.status === 'pending');
      const step = currentApprovalStep(approvals);
      const mine = pending.find((a) => a.step === step && a.approverId === actor.userId);
      if (!mine && !scope.privileged) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'It is not your turn to approve this offer');
      if (decision === 'reject' && !body.comment) throw new ValidationError({ comment: 'Explain why you are rejecting this offer' });
      const by = await this.by(tx, actor);
      const target = mine ?? pending.find((a) => a.step === step);
      if (!target) throw new ConflictError('OFFER_NOT_PENDING', 'Nothing to approve');
      await tx.query(`UPDATE ats_offer_approvals SET status = $1, comment = $2, decided_at = now() WHERE id = $3`, [decision === 'approve' ? 'approved' : 'rejected', body.comment ?? null, target.id]);
      if (decision === 'reject') {
        await tx.query(`UPDATE ats_offers SET status = 'rejected', updated_at = now() WHERE id = $1`, [id]);
        await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: by, type: 'offer_rejected', data: { offerId: id, comment: body.comment } });
        await this.notifier.notify(tx, {
          userId: offer.createdBy,
          workspaceId,
          title: `Offer for ${offer.candidateName} was not approved`,
          body: body.comment ?? undefined,
          kind: 'recruit.offer_rejected',
          actionUrl: this.offerUrl(offer),
          actorId: actor.userId,
        });
        return { status: 'rejected' };
      }
      const remainingInStep = pending.filter((a) => a.step === step && a.id !== target.id);
      if (remainingInStep.length) return { status: 'pending_approval' };
      const next = pending.filter((a) => a.step !== step);
      if (next.length) {
        const nextStep = currentApprovalStep(next);
        await this.notifier.notifyMany(tx, next.filter((a) => a.step === nextStep).map((a) => a.approverId), {
          workspaceId,
          title: `Offer approval needed: ${offer.candidateName}`,
          body: `${offer.jobTitle} · approved by ${by.name}`,
          kind: 'recruit.offer_approval',
          actionUrl: this.offerUrl(offer),
          actorId: actor.userId,
        });
        return { status: 'pending_approval' };
      }
      await tx.query(`UPDATE ats_offers SET status = 'approved', updated_at = now() WHERE id = $1`, [id]);
      await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: by, type: 'offer_approved', data: { offerId: id } });
      await this.notifier.notify(tx, {
        userId: offer.createdBy,
        workspaceId,
        title: `Offer for ${offer.candidateName} is approved — ready to send`,
        kind: 'recruit.offer_approved',
        actionUrl: this.offerUrl(offer),
        actorId: actor.userId,
      });
      return { status: 'approved' };
    });
  }

  async send(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const { offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.WRITE, true);
      assertOffer('send', offer.status);
      if (offer.applicationStatus !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'This application is no longer active');
      const token = randomToken();
      const letter = offer.letterHtml ?? defaultOfferLetter(offer, await userName(tx, actor.userId));
      await tx.query(
        `UPDATE ats_offers SET status = 'sent', sent_at = now(), response_token_hash = $2, letter_html = $3, updated_at = now() WHERE id = $1`,
        [id, hashToken(token), letter],
      );
      const by = await this.by(tx, actor);
      await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: by, type: 'offer_sent', data: { offerId: id } });
      await this.moveToStageKey(tx, workspaceId, offer.applicationId, 'offer_released', by);
      await this.comms.send(tx, {
        workspaceId,
        category: 'offer',
        applicationId: offer.applicationId,
        sentBy: actor.userId,
        vars: {
          offer: {
            link: this.comms.link(`/offer/${token}`),
            expires: offer.expiresAt ? new Date(`${offer.expiresAt}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : 'further notice',
            title: offer.jobTitle,
          },
        },
        inApp: { title: `You have an offer from ${offer.companyName ?? 'the team'}`, actionUrl: `/careers/me/offers/${id}`, kind: 'offer' },
      });
      return { status: 'sent' };
    });
  }

  async withdraw(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof decisionBody>) {
    return this.sql.run(async (tx) => {
      const { offer } = await this.staffOffer(tx, actor, workspaceId, id, AccessLevel.UPDATE, true);
      assertOffer('withdraw', offer.status);
      await tx.query(`UPDATE ats_offers SET status = 'withdrawn', response_token_hash = NULL, decline_reason = COALESCE($2, decline_reason), updated_at = now() WHERE id = $1`, [id, body.comment ?? null]);
      await recordEvent(tx, { workspaceId, applicationId: offer.applicationId, candidateId: offer.candidateId, actor: await this.by(tx, actor), type: 'offer_withdrawn', data: { offerId: id, reason: body.comment ?? null } });
      return { status: 'withdrawn' };
    });
  }

  private async moveToStageKey(tx: SqlExecutor, workspaceId: string, applicationId: string, key: string, actor: ActorRef) {
    const [app] = await tx.query<{ jobId: string; candidateId: string; stageId: string; position: number }>(
      `SELECT a.job_id AS "jobId", a.candidate_id AS "candidateId", a.stage_id AS "stageId", s.position
         FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.id = $1 AND a.status = 'active'`,
      [applicationId],
    );
    if (!app) return;
    const [stage] = await tx.query<{ id: string; name: string; position: number }>(
      `SELECT id, name, position FROM ats_pipeline_stages WHERE job_id = $1 AND key = $2 AND deleted_at IS NULL LIMIT 1`,
      [app.jobId, key],
    );
    if (!stage || stage.id === app.stageId || stage.position < app.position) return;
    await tx.query(`UPDATE ats_applications SET stage_id = $2, stage_changed_at = now(), updated_at = now() WHERE id = $1`, [applicationId, stage.id]);
    await recordEvent(tx, { workspaceId, applicationId, candidateId: app.candidateId, actor, type: 'stage_changed', fromStageId: app.stageId, toStageId: stage.id, data: { stageName: stage.name, automatic: true } });
  }

  // --- Candidate ---------------------------------------------------------------------

  private async byRef(tx: SqlExecutor, ref: OfferRef, lock = false) {
    const offer =
      'token' in ref
        ? await this.load(tx, 'o.response_token_hash = $1', [hashToken(ref.token)], lock)
        : await this.load(tx, `o.id = $1 AND o.candidate_id IN (SELECT id FROM ats_candidates WHERE account_id = $2) AND o.status NOT IN ('draft','pending_approval','approved','rejected')`, [ref.offerId, ref.accountId], lock);
    if (!offer) throw new NotFoundError('Offer');
    return offer;
  }

  private candidateView(o: OfferRow) {
    const expired = isOfferExpired(o, new Date().toISOString().slice(0, 10));
    return {
      id: o.id,
      status: expired ? 'expired' : o.status,
      jobTitle: o.jobTitle,
      companyName: o.companyName,
      companyLogo: o.companyLogo,
      candidateName: o.candidateName,
      departmentName: o.departmentName,
      reportingManagerName: o.reportingManagerName,
      employmentType: o.employmentType,
      workLocation: o.workLocation,
      joiningDate: o.joiningDate,
      baseSalary: o.baseSalary,
      currency: o.currency,
      payFrequency: o.payFrequency,
      bonus: o.bonus,
      equity: o.equity,
      benefits: o.benefits,
      components: o.components,
      letterHtml: o.letterHtml,
      expiresAt: o.expiresAt,
      sentAt: o.sentAt,
      respondedAt: o.respondedAt,
      canRespond: o.status === 'sent' && !expired,
    };
  }

  async candidateOffers(accountId: string) {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<OfferRow>(
        `${OFFER_SELECT} WHERE c.account_id = $1 AND o.status IN ('sent','accepted','declined','expired') ORDER BY o.sent_at DESC NULLS LAST`,
        [accountId],
      );
      return { items: rows.map((r) => ({ ...this.candidateView(r), letterHtml: undefined })) };
    });
  }

  async candidateOffer(ref: OfferRef) {
    return this.sql.read(async (tx) => this.candidateView(await this.byRef(tx, ref)));
  }

  async respond(ref: OfferRef, body: { decision: 'accept' | 'decline'; signature?: string | null; reason?: string | null }, meta: { ip?: string | null; userAgent?: string | null }) {
    return this.sql.run(async (tx) => {
      const offer = await this.byRef(tx, ref, true);
      const view = this.candidateView(offer);
      if (!view.canRespond) throw new ConflictError('OFFER_CLOSED', view.status === 'expired' ? 'This offer has expired' : 'This offer can no longer be answered');
      if (body.decision === 'accept' && !body.signature?.trim()) throw new ValidationError({ signature: 'Type your full name to sign' });
      const status = body.decision === 'accept' ? 'accepted' : 'declined';
      await tx.query(`UPDATE ats_offers SET status = $2, responded_at = now(), decline_reason = $3, updated_at = now() WHERE id = $1`, [offer.id, status, body.decision === 'decline' ? (body.reason ?? null) : null]);
      const actor: ActorRef = { type: 'candidate', id: offer.candidateAccountId, name: offer.candidateName };
      await recordEvent(tx, {
        workspaceId: offer.workspaceId,
        applicationId: offer.applicationId,
        candidateId: offer.candidateId,
        actor,
        type: status === 'accepted' ? 'offer_accepted' : 'offer_declined',
        data: { offerId: offer.id, reason: body.reason ?? null },
      });
      await audit(tx, {
        workspaceId: offer.workspaceId,
        actor,
        entity: 'offer',
        entityId: offer.id,
        action: status,
        data: { signature: body.signature?.trim() ?? null, ip: meta.ip ?? null, userAgent: meta.userAgent?.slice(0, 300) ?? null },
      });
      if (status === 'accepted') await this.moveToStageKey(tx, offer.workspaceId, offer.applicationId, 'offer_accepted', actor);
      const team = await hiringTeamIds(tx, offer.jobId, ['recruiter', 'hiring_manager']);
      await this.notifier.notifyMany(tx, [...new Set([offer.createdBy, ...team])], {
        workspaceId: offer.workspaceId,
        title: status === 'accepted' ? `🎉 ${offer.candidateName} accepted the offer` : `${offer.candidateName} declined the offer`,
        body: status === 'declined' && body.reason ? body.reason : undefined,
        kind: status === 'accepted' ? 'recruit.offer_accepted' : 'recruit.offer_declined',
        actionUrl: this.offerUrl(offer),
      });
      return { status };
    });
  }

  async expireTick() {
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_offers SET status = 'expired', updated_at = now() WHERE status = 'sent' AND expires_at IS NOT NULL AND expires_at < current_date`),
    );
  }

  // --- Hire → HRMS employee -------------------------------------------------------------

  async hire(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof hireBody>) {
    const prep = await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.offers);
      this.access.require(scope, RECRUIT_SLUGS.offers, AccessLevel.UPDATE, 'You cannot hire candidates');
      const app = await this.access.requireApplication(tx, scope, applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      const [existing] = await tx.query<{ employeeId: string }>(`SELECT employee_id AS "employeeId" FROM ats_hires WHERE application_id = $1`, [applicationId]);
      if (existing) throw new ConflictError('ALREADY_HIRED', 'This candidate has already been hired', { employeeId: existing.employeeId });
      const [offer] = await tx.query<OfferRow>(`${OFFER_SELECT} WHERE o.application_id = $1 AND o.status = 'accepted' ORDER BY o.version DESC LIMIT 1`, [applicationId]);
      if (!offer) throw new ConflictError('NO_ACCEPTED_OFFER', 'The candidate must accept an offer before they can be hired');
      const [cand] = await tx.query<{
        firstName: string; lastName: string; email: string; phone: string | null; location: string | null; headline: string | null;
        skills: string[]; education: unknown[]; experience: unknown[]; certifications: unknown[]; links: Record<string, string | null>; photoUrl: string | null;
      }>(
        `SELECT first_name AS "firstName", last_name AS "lastName", email, phone, location, headline, skills,
                education, experience, certifications, links, photo_url AS "photoUrl"
           FROM ats_candidates WHERE id = $1`,
        [app.candidateId],
      );
      if (!cand) throw new NotFoundError('Candidate', app.candidateId);
      if (body.linkEmployeeId) {
        const [emp] = await tx.query(`SELECT 1 FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.linkEmployeeId, workspaceId]);
        if (!emp) throw new ValidationError({ linkEmployeeId: 'Unknown employee' });
      } else {
        const [dupe] = await tx.query<{ id: string }>(`SELECT id FROM peo_employees WHERE workspace_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL`, [workspaceId, cand.email]);
        if (dupe) throw new ConflictError('EMPLOYEE_EXISTS', 'An employee with this email already exists — link to them instead', { employeeId: dupe.id });
      }
      return { app, offer, cand };
    });

    let employeeId = body.linkEmployeeId ?? null;
    let onboarding: { workflowId: string | null; reason: string | null } | null = null;
    if (!employeeId) {
      const input = createEmployeeBodySchema.parse({
        employeeCode: body.employeeCode ?? null,
        firstName: prep.cand.firstName,
        lastName: prep.cand.lastName || '-',
        email: prep.cand.email,
        phone: prep.cand.phone ?? null,
        jobTitle: prep.offer.jobTitle,
        departmentId: prep.offer.departmentId,
        designationId: prep.offer.designationId,
        managerId: prep.offer.reportingManagerId,
        employmentType: prep.offer.employmentType as 'full_time',
        joinDate: prep.offer.joiningDate,
        salary: prep.offer.payFrequency === 'year' ? prep.offer.baseSalary : prep.offer.payFrequency === 'month' ? prep.offer.baseSalary * 12 : null,
        currency: prep.offer.currency,
        city: prep.cand.location?.split(',')[0]?.trim().slice(0, 100) || null,
        country: prep.cand.location?.includes(',') ? prep.cand.location.split(',').pop()?.trim().slice(0, 100) || null : null,
        bio: prep.cand.headline?.slice(0, 2000) ?? null,
        avatarUrl: prep.cand.photoUrl?.slice(0, 500) ?? null,
        skills: (prep.cand.skills ?? []).slice(0, 40).map((s) => s.slice(0, 40)),
        enableLogin: body.enableLogin,
        roleId: body.roleId,
      });
      const employee = await this.employees.create(actor, workspaceId, input);
      employeeId = employee.id;
      onboarding = employee.onboarding ?? { workflowId: null, reason: null };
    }

    const report = await this.sql.run(async (tx) => {
      const by = await this.by(tx, actor);
      const [org] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
      const transferred: { name: string; kind: string }[] = [];
      const docs = await tx.query<{ fileName: string; mimeType: string; sizeBytes: number; storageKey: string; label: string }>(
        `SELECT r.file_name AS "fileName", r.mime_type AS "mimeType", r.size_bytes AS "sizeBytes", r.storage_key AS "storageKey", r.label
           FROM ats_applications a JOIN ats_resumes r ON r.id = a.resume_id WHERE a.id = $1
         UNION ALL
         SELECT d->>'fileName', d->>'mimeType', (d->>'sizeBytes')::int, d->>'storageKey', COALESCE(d->>'label', 'Application document')
           FROM ats_applications a, jsonb_array_elements(a.documents) d WHERE a.id = $1 AND d ? 'storageKey'`,
        [applicationId],
      );
      for (const doc of docs) {
        const docId = randomUUID();
        await tx.query(
          `INSERT INTO peo_documents (id, organization_id, workspace_id, employee_id, name, category, description, status, current_version,
                                      file_name, mime_type, size_bytes, storage_key, uploaded_by, uploaded_at, created_by)
           VALUES ($1,$2,$3,$4,$5,'other',$6,'uploaded',1,$7,$8,$9,$10,$11,now(),$11)`,
          [docId, org?.organizationId, workspaceId, employeeId, doc.label || doc.fileName, 'Transferred from recruiting', doc.fileName, doc.mimeType, doc.sizeBytes, doc.storageKey, actor.userId],
        );
        await tx.query(
          `INSERT INTO peo_document_versions (id, document_id, version_number, file_name, mime_type, size_bytes, storage_key, notes, uploaded_by)
           VALUES ($1,$2,1,$3,$4,$5,$6,'Transferred from recruiting',$7)`,
          [randomUUID(), docId, doc.fileName, doc.mimeType, doc.sizeBytes, doc.storageKey, actor.userId],
        );
        transferred.push({ name: doc.fileName, kind: 'document' });
      }
      await tx.query(
        `INSERT INTO ats_employee_backgrounds (employee_id, workspace_id, education, employment_history, certifications, links, source_application_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (employee_id) DO UPDATE SET education = EXCLUDED.education, employment_history = EXCLUDED.employment_history,
                certifications = EXCLUDED.certifications, links = EXCLUDED.links, source_application_id = EXCLUDED.source_application_id`,
        [
          employeeId, workspaceId, json(prep.cand.education ?? []), json(prep.cand.experience ?? []), json(prep.cand.certifications ?? []),
          json(prep.cand.links ?? {}), applicationId,
        ],
      );
      const transferReport = {
        documents: transferred,
        profile: ['name', 'email', 'phone', 'location', 'skills', 'headline', 'photo'],
        background: { education: (prep.cand.education ?? []).length, experience: (prep.cand.experience ?? []).length, certifications: (prep.cand.certifications ?? []).length },
        offer: { id: prep.offer.id, baseSalary: prep.offer.baseSalary, currency: prep.offer.currency, joiningDate: prep.offer.joiningDate },
        onboardingStarted: Boolean(onboarding?.workflowId),
        onboardingWorkflowId: onboarding?.workflowId ?? null,
        onboardingNote: onboarding === null ? 'Linked to an existing employee; no new onboarding was started' : onboarding.reason,
      };
      await tx.query(
        `INSERT INTO ats_hires (application_id, workspace_id, employee_id, offer_id, linked_existing, transfer_report, hired_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [applicationId, workspaceId, employeeId, prep.offer.id, Boolean(body.linkEmployeeId), json(transferReport), actor.userId],
      );
      const [hiredStage] = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM ats_pipeline_stages WHERE job_id = $1 AND category = 'hired' AND deleted_at IS NULL ORDER BY position LIMIT 1`,
        [prep.app.jobId],
      );
      await tx.query(
        `UPDATE ats_applications SET status = 'hired', hired_at = now(), stage_id = COALESCE($2, stage_id), stage_changed_at = now(), updated_at = now() WHERE id = $1`,
        [applicationId, hiredStage?.id ?? null],
      );
      await recordEvent(tx, {
        workspaceId,
        applicationId,
        candidateId: prep.app.candidateId,
        actor: by,
        type: 'hired',
        fromStageId: prep.app.stageId,
        toStageId: hiredStage?.id ?? null,
        data: { employeeId, offerId: prep.offer.id, linkedExisting: Boolean(body.linkEmployeeId) },
      });
      await audit(tx, { workspaceId, actor: by, entity: 'hire', entityId: applicationId, action: 'hired', data: { employeeId } });
      const [job] = await tx.query<{ vacancies: number; hired: number }>(
        `SELECT j.vacancies, (SELECT count(*)::int FROM ats_applications x WHERE x.job_id = j.id AND x.status = 'hired') AS hired FROM ats_jobs j WHERE j.id = $1`,
        [prep.app.jobId],
      );
      const filled = job ? job.vacancies > 0 && job.hired >= job.vacancies : false;
      if (prep.offer.candidateAccountId) await this.comms.notifyCandidate(tx, prep.offer.candidateAccountId, {
        workspaceId,
        kind: 'hired',
        title: `Welcome to ${prep.offer.companyName ?? 'the team'}!`,
        body: `Your onboarding for ${prep.offer.jobTitle} starts on ${prep.offer.joiningDate}.`,
        actionUrl: '/careers/me/applications',
      });
      return { ...transferReport, jobFilled: filled };
    });

    this.logger.info({ applicationId, employeeId }, 'candidate hired into HRMS');
    return {
      employeeId,
      employeeUrl: `/org/${prep.offer.organizationId}/w/${workspaceId}/people/employees/${employeeId}`,
      report,
    };
  }
}
