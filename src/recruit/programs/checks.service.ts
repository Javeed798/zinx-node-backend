import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { hiringTeamIds, staffPageUrl } from '../application-core.js';
import { audit, hashToken, json, RECRUIT_SLUGS, randomToken, recordEvent, userName } from '../common.js';
import { emailHtml, type RecruitComms } from '../comms.service.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { adjudicateBody, backgroundRequestBody, backgroundUpdateBody, consentBody, referenceAnswerBody, referenceRequestBody } from './programs.schemas.js';

export const CHECK_TYPES = ['identity', 'criminal', 'employment', 'education', 'credit', 'driving', 'drug', 'right_to_work'] as const;
export type CheckType = (typeof CHECK_TYPES)[number];
export type CheckItem = { type: CheckType; status: 'pending' | 'clear' | 'consider' | 'unable'; note?: string | null };

const CONSENT_DAYS = 14;
const REFERENCE_DAYS = 10;
/** Waiting period between the pre-adverse notice and a final adverse decision (dispute window). */
export const ADVERSE_WAIT_DAYS = 5;
const MAX_REFERENCES = 5;

export const REFERENCE_QUESTIONS = [
  { id: 'context', label: 'How do you know the candidate, and for how long did you work together?' },
  { id: 'strengths', label: 'What are their main strengths?' },
  { id: 'growth', label: 'Where could they grow or need support?' },
  { id: 'teamwork', label: 'How did they work with others?' },
] as const;

/**
 * Screening vendors plug in here. `start` returns the vendor's reference (or null when results are
 * entered by hand); results come back through `BackgroundChecksService.update` (staff or a vendor webhook).
 */
export interface BackgroundProvider {
  readonly name: string;
  start(input: { checkId: string; candidate: { name: string; email: string }; package: string; checks: CheckType[] }): Promise<{ externalRef: string | null }>;
}

export class ManualBackgroundProvider implements BackgroundProvider {
  readonly name = 'manual';
  async start(): Promise<{ externalRef: string | null }> {
    return { externalRef: null };
  }
}

type BackgroundRow = {
  id: string;
  workspaceId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  status: string;
  adjudication: string;
  checks: CheckItem[];
  preAdverseAt: string | null;
  resultSummary: string | null;
  provider: string;
  package: string;
};

/**
 * Background checks (candidate consent → provider → result → adjudication with a pre-adverse
 * notice and waiting period before any adverse decision) and reference checks (referees answer a
 * short questionnaire through a private link). Visible to the application's hiring team; only
 * people who manage the pipeline can request or adjudicate.
 */
export class ChecksService {
  readonly #providers: Map<string, BackgroundProvider>;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    providers: readonly BackgroundProvider[] = [new ManualBackgroundProvider()],
  ) {
    this.#providers = new Map(providers.map((p) => [p.name, p]));
  }

  providers(): string[] {
    return [...this.#providers.keys()];
  }

  async forApplication(actor: Actor, workspaceId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId);
      const background = await tx.query(
        `SELECT b.id, b.provider, b.package, b.checks, b.status, b.consented_at AS "consentedAt", b.consent_expires_at AS "consentExpiresAt",
                b.result_summary AS "resultSummary", b.adjudication, b.pre_adverse_at AS "preAdverseAt", b.adverse_at AS "adverseAt",
                b.external_ref AS "externalRef", b.requested_at AS "requestedAt", b.completed_at AS "completedAt",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "requestedByName"
           FROM ats_background_checks b LEFT JOIN core_users u ON u.id = b.requested_by
          WHERE b.application_id = $1 ORDER BY b.requested_at DESC`,
        [applicationId],
      );
      const references = await tx.query(
        `SELECT r.id, r.referee_name AS "refereeName", r.referee_email AS "refereeEmail", r.relationship, r.company, r.status, r.answers,
                r.rating, r.would_rehire AS "wouldRehire", r.requested_at AS "requestedAt", r.expires_at AS "expiresAt", r.completed_at AS "completedAt"
           FROM ats_reference_checks r WHERE r.application_id = $1 ORDER BY r.requested_at DESC`,
        [applicationId],
      );
      let canManage = true;
      try {
        await this.access.requireJobManager(tx, scope, app.jobId);
      } catch {
        canManage = false;
      }
      // Results and referees' opinions are for the people deciding; the rest of the panel sees progress only.
      const pick = (row: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));
      return {
        background: canManage ? background : background.map((b) => pick(b, ['id', 'package', 'status', 'requestedAt', 'completedAt'])),
        references: canManage ? references : references.map((r) => pick(r, ['id', 'refereeName', 'relationship', 'status', 'requestedAt', 'completedAt'])),
        canManage,
        checkTypes: CHECK_TYPES,
        providers: this.providers(),
        referenceQuestions: REFERENCE_QUESTIONS,
        adverseWaitDays: ADVERSE_WAIT_DAYS,
      };
    });
  }

  // --- Background checks ------------------------------------------------------------------------

  async requestBackground(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof backgroundRequestBody>) {
    const provider = this.#providers.get(body.provider ?? 'manual');
    if (!provider) throw new ValidationError({ provider: 'Unknown screening provider' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId, { lock: true });
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'Background checks need an active application');
      const [open] = await tx.query(`SELECT 1 FROM ats_background_checks WHERE application_id = $1 AND status IN ('consent_pending','in_progress')`, [applicationId]);
      if (open) throw new ConflictError('CHECK_IN_PROGRESS', 'A background check is already in progress for this application');
      const id = randomUUID();
      const token = randomToken();
      const checks: CheckItem[] = [...new Set(body.checks)].map((type) => ({ type, status: 'pending' }));
      await tx.query(
        `INSERT INTO ats_background_checks (id, workspace_id, application_id, candidate_id, provider, package, checks, status, consent_token_hash, consent_expires_at, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'consent_pending',$8, now() + make_interval(days => ${CONSENT_DAYS}), $9)`,
        [id, workspaceId, applicationId, app.candidateId, provider.name, body.package, json(checks), hashToken(token), actor.userId],
      );
      await this.comms.send(tx, {
        workspaceId,
        category: 'background_check',
        applicationId,
        subject: 'Background check consent for {{job.title}}',
        body:
          `Hi {{candidate.firstName}},\n\nAs part of the next step for the {{job.title}} role, {{company.name}} would like to run a background check ` +
          `(${checks.map((c) => c.type.replace(/_/g, ' ')).join(', ')}). Nothing is checked until you review what is included and give your consent:\n\n` +
          `${this.comms.link(`/careers/checks/background/${token}`)}\n\nThe link is valid for ${CONSENT_DAYS} days. Reply to this email with any questions.\n\n{{recruiter.name}}`,
        inApp: { title: 'Background check consent requested', kind: 'background_check' },
      });
      await this.event(tx, workspaceId, app, actor, 'background_check_requested', { checkId: id, package: body.package, checks: body.checks });
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof backgroundUpdateBody>) {
    return this.sql.run(async (tx) => {
      const { row, scope } = await this.requireCheck(tx, actor, workspaceId, id);
      if (['cancelled', 'expired'].includes(row.status)) throw new ConflictError('CHECK_CLOSED', 'This background check is closed');
      if (body.status === 'cancelled') {
        await tx.query(`UPDATE ats_background_checks SET status = 'cancelled', consent_token_hash = NULL, updated_at = now() WHERE id = $1`, [id]);
        await this.event(tx, workspaceId, row, actor, 'background_check_cancelled', { checkId: id });
        return { id, status: 'cancelled' };
      }
      if (row.status === 'consent_pending') throw new ConflictError('CONSENT_REQUIRED', 'Results can only be recorded after the candidate consents');
      const checks = mergeChecks(row.checks, body.checks ?? []);
      const status = body.status ?? (checks.every((c) => c.status !== 'pending') ? (checks.some((c) => c.status !== 'clear') ? 'consider' : 'clear') : 'in_progress');
      await tx.query(
        `UPDATE ats_background_checks SET checks = $2::jsonb, status = $3, result_summary = COALESCE($4, result_summary), external_ref = COALESCE($5, external_ref),
                completed_at = CASE WHEN $3 IN ('clear','consider') THEN COALESCE(completed_at, now()) ELSE NULL END, updated_at = now()
          WHERE id = $1`,
        [id, json(checks), status, body.resultSummary ?? null, body.externalRef ?? null],
      );
      if (['clear', 'consider'].includes(status) && !['clear', 'consider'].includes(row.status)) {
        for (const userId of await hiringTeamIds(tx, row.jobId)) {
          await this.notifier.notify(tx, {
            userId,
            workspaceId,
            title: status === 'clear' ? 'Background check clear' : 'Background check needs review',
            kind: 'recruit.background_check',
            actionUrl: staffPageUrl(scope.organizationId, workspaceId, `candidates/${row.candidateId}?application=${row.applicationId}`),
            actorId: actor.userId,
          });
        }
        await this.event(tx, workspaceId, row, actor, 'background_check_completed', { checkId: id, result: status });
      }
      return { id, status };
    });
  }

  async adjudicate(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof adjudicateBody>) {
    return this.sql.run(async (tx) => {
      const { row } = await this.requireCheck(tx, actor, workspaceId, id);
      if (!['clear', 'consider'].includes(row.status)) throw new ConflictError('CHECK_NOT_COMPLETE', 'Adjudicate once results are in');
      if (body.action === 'proceed') {
        await tx.query(`UPDATE ats_background_checks SET adjudication = 'proceed', adjudicated_by = $2, updated_at = now() WHERE id = $1`, [id, actor.userId]);
      } else if (body.action === 'pre_adverse') {
        if (row.status !== 'consider') throw new ConflictError('CHECK_CLEAR', 'A clear check cannot lead to adverse action');
        if (row.adjudication !== 'none') throw new ConflictError('ALREADY_ADJUDICATED', 'This check was already adjudicated');
        await tx.query(`UPDATE ats_background_checks SET adjudication = 'pre_adverse', pre_adverse_at = now(), adjudicated_by = $2, updated_at = now() WHERE id = $1`, [
          id,
          actor.userId,
        ]);
        await this.comms.send(tx, {
          workspaceId,
          category: 'background_pre_adverse',
          applicationId: row.applicationId,
          subject: 'About your background check for {{job.title}}',
          body:
            `Hi {{candidate.firstName}},\n\nYour background check returned information that may affect our decision on the {{job.title}} role. ` +
            `Before any decision is made, you have ${ADVERSE_WAIT_DAYS} days to review it and tell us if anything is inaccurate or incomplete.\n\n` +
            `Summary: ${row.resultSummary ?? 'See the attached report from the screening provider.'}\n\n` +
            (body.note ? `${body.note}\n\n` : '') +
            `Please reply to this email to dispute or explain any item.\n\n{{recruiter.name}}`,
          inApp: { title: 'Please review your background check', kind: 'background_check' },
        });
      } else {
        if (row.adjudication !== 'pre_adverse' || !row.preAdverseAt) throw new ConflictError('PRE_ADVERSE_REQUIRED', 'Send the pre-adverse notice first');
        const waitUntil = new Date(row.preAdverseAt).getTime() + ADVERSE_WAIT_DAYS * 86_400_000;
        if (Date.now() < waitUntil) {
          throw new ConflictError('WAITING_PERIOD', `The candidate has until ${new Date(waitUntil).toISOString().slice(0, 10)} to respond`, { until: new Date(waitUntil).toISOString() });
        }
        await tx.query(`UPDATE ats_background_checks SET adjudication = 'adverse', adverse_at = now(), adjudicated_by = $2, updated_at = now() WHERE id = $1`, [id, actor.userId]);
        await this.comms.send(tx, {
          workspaceId,
          category: 'background_adverse',
          applicationId: row.applicationId,
          subject: 'Decision on your application for {{job.title}}',
          body:
            `Hi {{candidate.firstName}},\n\nAfter reviewing your background check and the time given to respond, we are unable to move forward with your application ` +
            `for the {{job.title}} role.${body.note ? `\n\n${body.note}` : ''}\n\nYou may request a copy of the report and dispute its accuracy with the screening provider.\n\n{{recruiter.name}}`,
          inApp: { title: 'Update on your application', kind: 'background_check' },
        });
      }
      await this.event(tx, workspaceId, row, actor, `background_${body.action}`, { checkId: id, note: body.note ?? null });
      return { id, adjudication: body.action };
    });
  }

  private async requireCheck(tx: SqlExecutor, actor: Actor, workspaceId: string, id: string) {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
    const [row] = await tx.query<BackgroundRow>(
      `SELECT b.id, b.workspace_id AS "workspaceId", b.application_id AS "applicationId", b.candidate_id AS "candidateId", a.job_id AS "jobId",
              b.status, b.adjudication, b.checks, b.pre_adverse_at AS "preAdverseAt", b.result_summary AS "resultSummary", b.provider, b.package
         FROM ats_background_checks b JOIN ats_applications a ON a.id = b.application_id
        WHERE b.id = $1 AND b.workspace_id = $2 FOR UPDATE OF b`,
      [id, workspaceId],
    );
    if (!row) throw new NotFoundError('Background check', id);
    await this.access.requireApplication(tx, scope, row.applicationId);
    await this.access.requireJobManager(tx, scope, row.jobId);
    return { row, scope };
  }

  // --- Candidate consent (public, token) ---------------------------------------------------------

  async consentView(token: string) {
    return this.sql.read(async (tx) => {
      const row = await this.byConsentToken(tx, token);
      return {
        companyName: row.companyName,
        jobTitle: row.jobTitle,
        package: row.package,
        checks: row.checks.map((c) => c.type),
        status: row.status,
        consented: Boolean(row.consentedAt),
        expired: row.status === 'consent_pending' && new Date(row.expiresAt).getTime() < Date.now(),
      };
    });
  }

  async consent(token: string, body: z.infer<typeof consentBody>) {
    return this.sql.run(async (tx) => {
      const row = await this.byConsentToken(tx, token, true);
      if (row.status !== 'consent_pending') throw new ConflictError('ALREADY_CONSENTED', 'This check is no longer waiting for consent');
      if (new Date(row.expiresAt).getTime() < Date.now()) throw new ConflictError('CONSENT_EXPIRED', 'This consent link has expired. Ask the recruiter for a new one.');
      const [candidate] = await tx.query<{ name: string; email: string }>(`SELECT trim(concat_ws(' ', first_name, last_name)) AS name, email FROM ats_candidates WHERE id = $1`, [
        row.candidateId,
      ]);
      if (!body.agree) {
        await tx.query(`UPDATE ats_background_checks SET status = 'cancelled', consent_token_hash = NULL, updated_at = now() WHERE id = $1`, [row.id]);
        await this.event(tx, row.workspaceId, row, null, 'background_consent_declined', { checkId: row.id });
        return { status: 'cancelled' };
      }
      const provider = this.#providers.get(row.provider) ?? new ManualBackgroundProvider();
      const started = await provider.start({ checkId: row.id, candidate: candidate ?? { name: body.fullName, email: '' }, package: row.package, checks: row.checks.map((c) => c.type) });
      await tx.query(
        `UPDATE ats_background_checks SET status = 'in_progress', consent_name = $2, consented_at = now(), consent_token_hash = NULL, external_ref = $3, updated_at = now()
          WHERE id = $1`,
        [row.id, body.fullName, started.externalRef],
      );
      await this.event(tx, row.workspaceId, row, null, 'background_consent_given', { checkId: row.id });
      return { status: 'in_progress' };
    });
  }

  private async byConsentToken(tx: SqlExecutor, token: string, lock = false) {
    const [row] = await tx.query<BackgroundRow & { companyName: string | null; jobTitle: string; consentedAt: string | null; expiresAt: string }>(
      `SELECT b.id, b.workspace_id AS "workspaceId", b.application_id AS "applicationId", b.candidate_id AS "candidateId", a.job_id AS "jobId",
              b.status, b.adjudication, b.checks, b.pre_adverse_at AS "preAdverseAt", b.result_summary AS "resultSummary", b.provider, b.package,
              cp.name AS "companyName", j.title AS "jobTitle", b.consented_at AS "consentedAt", b.consent_expires_at AS "expiresAt"
         FROM ats_background_checks b JOIN ats_applications a ON a.id = b.application_id JOIN ats_jobs j ON j.id = a.job_id
         LEFT JOIN ats_company_profiles cp ON cp.workspace_id = b.workspace_id
        WHERE b.consent_token_hash = $1${lock ? ' FOR UPDATE OF b' : ''}`,
      [hashToken(token)],
    );
    if (!row) throw new NotFoundError('Background check', 'link');
    return row;
  }

  // --- Reference checks -------------------------------------------------------------------------

  async requestReference(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof referenceRequestBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId, { lock: true });
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'Reference checks need an active application');
      const [counts] = await tx.query<{ n: number; same: number; candidateEmail: string }>(
        `SELECT (SELECT count(*)::int FROM ats_reference_checks WHERE application_id = $1 AND status <> 'cancelled') AS n,
                (SELECT count(*)::int FROM ats_reference_checks WHERE application_id = $1 AND lower(referee_email) = lower($2) AND status IN ('requested','completed')) AS same,
                (SELECT email FROM ats_candidates WHERE id = $3) AS "candidateEmail"`,
        [applicationId, body.refereeEmail, app.candidateId],
      );
      if ((counts?.n ?? 0) >= MAX_REFERENCES) throw new ConflictError('TOO_MANY_REFERENCES', `Up to ${MAX_REFERENCES} references per application`);
      if (counts?.same) throw new ConflictError('DUPLICATE_REFERENCE', 'This referee was already asked');
      if (counts?.candidateEmail?.toLowerCase() === body.refereeEmail.toLowerCase()) throw new ValidationError({ refereeEmail: 'A referee cannot be the candidate' });
      const id = randomUUID();
      const token = randomToken();
      await tx.query(
        `INSERT INTO ats_reference_checks (id, workspace_id, application_id, candidate_id, referee_name, referee_email, relationship, company, token_hash, expires_at, requested_by)
         VALUES ($1,$2,$3,$4,$5,lower($6),$7,$8,$9, now() + make_interval(days => ${REFERENCE_DAYS}), $10)`,
        [id, workspaceId, applicationId, app.candidateId, body.refereeName, body.refereeEmail, body.relationship ?? null, body.company ?? null, hashToken(token), actor.userId],
      );
      const [ctx] = await tx.query<{ candidateName: string; companyName: string | null; jobTitle: string }>(
        `SELECT trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", cp.name AS "companyName", j.title AS "jobTitle"
           FROM ats_applications a JOIN ats_candidates c ON c.id = a.candidate_id JOIN ats_jobs j ON j.id = a.job_id
           LEFT JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id WHERE a.id = $1`,
        [applicationId],
      );
      const sender = await userName(tx, actor.userId);
      const company = ctx?.companyName ?? 'our company';
      const link = this.comms.link(`/careers/reference/${token}`);
      const text =
        `Hello ${body.refereeName},\n\n${ctx?.candidateName ?? 'A candidate'} is being considered for the ${ctx?.jobTitle ?? ''} role at ${company} ` +
        `and named you as a reference. Would you answer a few short questions? It takes about five minutes:\n\n${link}\n\n` +
        `The link is valid for ${REFERENCE_DAYS} days. If you would rather not, you can decline on the same page.\n\n${sender}, ${company}`;
      // Referees are not candidates: mailed directly, never added to the candidate's message history.
      await this.comms.outbox.enqueue(tx, {
        to: body.refereeEmail,
        subject: `Reference request for ${ctx?.candidateName ?? 'a candidate'}`,
        text,
        html: emailHtml(text),
        workspaceId,
        applicationId,
        category: 'reference_request',
      });
      await this.event(tx, workspaceId, app, actor, 'reference_requested', { referenceId: id, refereeName: body.refereeName });
      return { id };
    });
  }

  async cancelReference(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const [row] = await tx.query<{ applicationId: string; status: string }>(
        `SELECT application_id AS "applicationId", status FROM ats_reference_checks WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!row) throw new NotFoundError('Reference check', id);
      const app = await this.access.requireApplication(tx, scope, row.applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (row.status !== 'requested') throw new ConflictError('REFERENCE_CLOSED', 'Only open requests can be cancelled');
      await tx.query(`UPDATE ats_reference_checks SET status = 'cancelled', token_hash = 'cancelled:' || id WHERE id = $1`, [id]);
      return { id };
    });
  }

  async referenceView(token: string) {
    return this.sql.read(async (tx) => {
      const row = await this.byReferenceToken(tx, token);
      return {
        refereeName: row.refereeName,
        candidateName: row.candidateName,
        companyName: row.companyName,
        jobTitle: row.jobTitle,
        questions: REFERENCE_QUESTIONS,
        status: row.status === 'requested' && new Date(row.expiresAt).getTime() < Date.now() ? 'expired' : row.status,
      };
    });
  }

  async referenceAnswer(token: string, body: z.infer<typeof referenceAnswerBody>) {
    return this.sql.run(async (tx) => {
      const row = await this.byReferenceToken(tx, token, true);
      if (row.status !== 'requested') throw new ConflictError('REFERENCE_CLOSED', 'This reference request is closed');
      if (new Date(row.expiresAt).getTime() < Date.now()) throw new ConflictError('REFERENCE_EXPIRED', 'This reference request has expired');
      if (body.decline) {
        await tx.query(`UPDATE ats_reference_checks SET status = 'declined', completed_at = now() WHERE id = $1`, [row.id]);
      } else {
        const answers = Object.fromEntries(REFERENCE_QUESTIONS.map((q) => [q.id, (body.answers?.[q.id] ?? '').slice(0, 4000)]));
        if (!body.rating || !body.wouldRehire) throw new ValidationError({ rating: 'Give an overall rating and whether you would work with them again' });
        await tx.query(
          `UPDATE ats_reference_checks SET status = 'completed', answers = $2::jsonb, rating = $3, would_rehire = $4, completed_at = now() WHERE id = $1`,
          [row.id, json(answers), body.rating, body.wouldRehire],
        );
      }
      await this.event(tx, row.workspaceId, row, null, body.decline ? 'reference_declined' : 'reference_completed', { referenceId: row.id, refereeName: row.refereeName });
      const [ws] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [row.workspaceId]);
      if (row.requestedBy) {
        await this.notifier.notify(tx, {
          userId: row.requestedBy,
          workspaceId: row.workspaceId,
          title: body.decline ? `${row.refereeName} declined the reference request` : `Reference received from ${row.refereeName}`,
          kind: 'recruit.reference',
          actionUrl: ws ? staffPageUrl(ws.organizationId, row.workspaceId, `candidates/${row.candidateId}?application=${row.applicationId}`) : null,
        });
      }
      return { status: body.decline ? 'declined' : 'completed' };
    });
  }

  private async byReferenceToken(tx: SqlExecutor, token: string, lock = false) {
    const [row] = await tx.query<{
      id: string;
      workspaceId: string;
      applicationId: string;
      candidateId: string;
      jobId: string;
      refereeName: string;
      candidateName: string;
      companyName: string | null;
      jobTitle: string;
      status: string;
      expiresAt: string;
      requestedBy: string | null;
    }>(
      `SELECT r.id, r.workspace_id AS "workspaceId", r.application_id AS "applicationId", r.candidate_id AS "candidateId", a.job_id AS "jobId",
              r.referee_name AS "refereeName", c.first_name || CASE WHEN c.last_name <> '' THEN ' ' || left(c.last_name, 1) || '.' ELSE '' END AS "candidateName",
              cp.name AS "companyName", j.title AS "jobTitle", r.status, r.expires_at AS "expiresAt", r.requested_by AS "requestedBy"
         FROM ats_reference_checks r JOIN ats_applications a ON a.id = r.application_id JOIN ats_candidates c ON c.id = r.candidate_id
         JOIN ats_jobs j ON j.id = a.job_id LEFT JOIN ats_company_profiles cp ON cp.workspace_id = r.workspace_id
        WHERE r.token_hash = $1${lock ? ' FOR UPDATE OF r' : ''}`,
      [hashToken(token)],
    );
    if (!row) throw new NotFoundError('Reference request', 'link');
    return row;
  }

  /** Expires unanswered consent and reference links. */
  async tick(): Promise<{ expired: number }> {
    return this.sql.run(async (tx) => {
      const a = await tx.query(
        `UPDATE ats_background_checks SET status = 'expired', consent_token_hash = NULL, updated_at = now()
          WHERE status = 'consent_pending' AND consent_expires_at < now() RETURNING id`,
      );
      const b = await tx.query(`UPDATE ats_reference_checks SET status = 'expired' WHERE status = 'requested' AND expires_at < now() RETURNING id`);
      return { expired: a.length + b.length };
    });
  }

  private async event(
    tx: SqlExecutor,
    workspaceId: string,
    app: { applicationId?: string; id?: string; candidateId: string },
    actor: Actor | null,
    type: string,
    data: Record<string, unknown>,
  ) {
    const applicationId = app.applicationId ?? app.id!;
    await recordEvent(tx, {
      workspaceId,
      applicationId,
      candidateId: app.candidateId,
      actor: actor ? { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) } : { type: 'candidate', id: null },
      type,
      data,
    });
    if (actor) await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'application', entityId: applicationId, action: type, data });
  }
}

function mergeChecks(current: CheckItem[], updates: { type: CheckType; status: CheckItem['status']; note?: string | null }[]): CheckItem[] {
  const byType = new Map(current.map((c) => [c.type, { ...c }]));
  for (const u of updates) {
    const item = byType.get(u.type);
    if (!item) throw new ValidationError({ checks: `${u.type} is not part of this check` });
    item.status = u.status;
    if (u.note !== undefined) item.note = u.note;
  }
  return [...byType.values()];
}

