import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { renderTemplate, textToHtml } from './common.js';
import type { MailOutbox } from './infra/mail-outbox.js';
import { emailSendAt, loadCommsPolicy, SMS_FOOTER, smsContent, smsSendAt, withSignature } from './messaging/comms-policy.js';
import { fitSms } from './messaging/text-channel.js';
import type { TextOutbox } from './messaging/text-outbox.js';

export type TemplateVars = Record<string, unknown>;

export type SendInput = {
  workspaceId: string;
  category: string;
  applicationId?: string | null;
  candidateId?: string | null;
  templateId?: string | null;
  subject?: string | null;
  body?: string | null;
  vars?: TemplateVars;
  sentBy?: string | null;
  ics?: { method: 'REQUEST' | 'CANCEL'; content: string } | null;
  /** Also drop an in-app notification into the candidate portal. */
  inApp?: { title: string; actionUrl?: string | null; kind?: string } | null;
  /** Hold delivery (e.g. delayed rejection). Persisted, so it survives restarts and can be cancelled. */
  delayMs?: number;
};

type Context = {
  candidateId: string | null;
  accountId: string | null;
  email: string | null;
  firstName: string;
  lastName: string;
  jobTitle: string | null;
  jobLocation: string | null;
  companyName: string | null;
  recruiterName: string | null;
  prefs: { email?: boolean; inApp?: boolean; sms?: boolean } | null;
  /** `ats_candidates.contact_blocked`: demo data, hard bounces, "never contact me" requests. */
  blocked: string | null;
  marketingOptOut: boolean;
};

/** Optional email engagement tracking (open pixel, signed click redirects). */
export type MailInstrumentation = {
  enabled(tx: SqlExecutor, workspaceId: string): Promise<boolean>;
  instrument(html: string, communicationId: string): string;
};

/** Categories emailed even when the candidate turned off "updates by email": they must act on them. */
const EMAIL_ALWAYS = new Set(['interview_invite', 'interview_rescheduled', 'interview_cancelled', 'offer', 'assessment_invite']);
/** Marketing (not about an application the candidate started): honours the unsubscribe link. */
const MARKETING = new Set(['nurture']);

/**
 * Centralised candidate communication. The `ats_communications` row (business
 * history) and its `ats_mail_outbox` delivery row are written inside the caller's
 * transaction, so a rolled-back action never emails and a committed one always does.
 * Every message passes the workspace's `CommsPolicy` (quiet hours, auto-acknowledge,
 * signature, sender identity) and, where the candidate consented, also goes out as a text.
 */
export class RecruitComms {
  constructor(
    readonly outbox: MailOutbox,
    readonly frontendUrl: string,
    readonly texts: TextOutbox | null = null,
    readonly tracking: MailInstrumentation | null = null,
  ) {}

  portalLink(path = ''): string {
    return `${this.frontendUrl.replace(/\/$/, '')}/careers/me${path}`;
  }

  link(path: string): string {
    return `${this.frontendUrl.replace(/\/$/, '')}${path}`;
  }

  private async context(tx: SqlExecutor, input: SendInput): Promise<Context | null> {
    if (input.applicationId) {
      const rows = await tx.query<Context>(
        `SELECT c.id AS "candidateId", c.account_id AS "accountId", c.email, c.first_name AS "firstName", c.last_name AS "lastName",
                j.title AS "jobTitle", array_to_string(j.locations, ', ') AS "jobLocation", cp.name AS "companyName",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "recruiterName", pr.notification_prefs AS prefs,
                c.contact_blocked AS blocked, c.marketing_opt_out_at IS NOT NULL AS "marketingOptOut"
           FROM ats_applications a
           JOIN ats_candidates c ON c.id = a.candidate_id
           JOIN ats_jobs j ON j.id = a.job_id
           LEFT JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
           LEFT JOIN core_users u ON u.id = COALESCE(a.recruiter_id, j.created_by)
           LEFT JOIN ats_candidate_profiles pr ON pr.account_id = c.account_id
          WHERE a.id = $1 AND a.workspace_id = $2`,
        [input.applicationId, input.workspaceId],
      );
      return rows[0] ?? null;
    }
    if (input.candidateId) {
      const rows = await tx.query<Context>(
        `SELECT c.id AS "candidateId", c.account_id AS "accountId", c.email, c.first_name AS "firstName", c.last_name AS "lastName",
                NULL AS "jobTitle", NULL AS "jobLocation", cp.name AS "companyName", NULL AS "recruiterName", pr.notification_prefs AS prefs,
                c.contact_blocked AS blocked, c.marketing_opt_out_at IS NOT NULL AS "marketingOptOut"
           FROM ats_candidates c
           LEFT JOIN ats_company_profiles cp ON cp.workspace_id = c.workspace_id
           LEFT JOIN ats_candidate_profiles pr ON pr.account_id = c.account_id
          WHERE c.id = $1 AND c.workspace_id = $2`,
        [input.candidateId, input.workspaceId],
      );
      return rows[0] ?? null;
    }
    return null;
  }

  async template(tx: SqlExecutor, workspaceId: string, category: string, templateId?: string | null) {
    const rows = await tx.query<{ id: string; subject: string; body: string }>(
      templateId
        ? `SELECT id, subject, body FROM ats_email_templates WHERE id = $2 AND workspace_id = $1 AND deleted_at IS NULL`
        : `SELECT id, subject, body FROM ats_email_templates
            WHERE workspace_id = $1 AND category = $2 AND is_active AND deleted_at IS NULL
            ORDER BY is_default DESC, updated_at DESC LIMIT 1`,
      [workspaceId, templateId ?? category],
    );
    return rows[0] ?? null;
  }

  /** Builds variables, renders and records the message; returns the communication id. */
  async send(tx: SqlExecutor, input: SendInput): Promise<string | null> {
    const ctx = await this.context(tx, input);
    if (ctx === null || !ctx.email) return null;
    const template = input.subject && input.body ? null : await this.template(tx, input.workspaceId, input.category, input.templateId);
    const subjectSource = input.subject ?? template?.subject;
    const bodySource = input.body ?? template?.body;
    if (!subjectSource || !bodySource) return null;

    const vars: TemplateVars = {
      candidate: { firstName: ctx.firstName, lastName: ctx.lastName, fullName: `${ctx.firstName} ${ctx.lastName}`.trim(), email: ctx.email },
      job: { title: ctx.jobTitle ?? '', location: ctx.jobLocation ?? '' },
      company: { name: ctx.companyName ?? 'our company' },
      recruiter: { name: ctx.recruiterName ?? 'The hiring team' },
      portal: { link: this.portalLink() },
      ...(input.vars ?? {}),
    };
    const policy = await loadCommsPolicy(tx, input.workspaceId);
    const subject = renderTemplate(subjectSource, vars);
    const body = withSignature(renderTemplate(bodySource, vars), policy, input.category);
    const id = randomUUID();
    const acknowledged = input.category !== 'application_received' || policy.autoAcknowledge;
    const suppressed = ctx.blocked ? `Contact blocked (${ctx.blocked})` : MARKETING.has(input.category) && ctx.marketingOptOut ? 'Unsubscribed from marketing email' : null;
    const emailAllowed = !suppressed && acknowledged && (ctx.prefs?.email !== false || EMAIL_ALWAYS.has(input.category));

    await tx.query(
      `INSERT INTO ats_communications
         (id, workspace_id, candidate_id, application_id, channel, category, template_id, to_address, subject, body, status, sent_by, error)
       VALUES ($1,$2,$3,$4,'email',$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        input.workspaceId,
        ctx.candidateId,
        input.applicationId ?? null,
        input.category,
        template?.id ?? input.templateId ?? null,
        ctx.email,
        subject,
        body,
        emailAllowed ? 'queued' : 'skipped',
        input.sentBy ?? null,
        suppressed,
      ],
    );
    // A blocked person gets nothing at all: no email, portal notice or text.
    if (ctx.blocked) return id;

    if (ctx.accountId && input.inApp !== null && ctx.prefs?.inApp !== false) {
      await this.notifyCandidate(tx, ctx.accountId, {
        workspaceId: input.workspaceId,
        kind: input.inApp?.kind ?? input.category,
        title: input.inApp?.title ?? subject,
        body: body.slice(0, 400),
        actionUrl: input.inApp?.actionUrl ?? '/careers/me',
      });
    }

    if (emailAllowed) {
      const requested = new Date(Date.now() + (input.delayMs && input.delayMs > 1_000 ? input.delayMs : 0));
      await this.outbox.enqueue(tx, {
        to: ctx.email,
        subject,
        text: body,
        html: this.tracking && (await this.tracking.enabled(tx, input.workspaceId)) ? this.tracking.instrument(emailHtml(body), id) : emailHtml(body),
        ics: input.ics ?? null,
        attachIcs: true,
        workspaceId: input.workspaceId,
        communicationId: id,
        applicationId: input.applicationId ?? null,
        category: input.category,
        sendAt: emailSendAt(policy, input.category, requested),
        fromName: policy.fromName,
        replyTo: policy.replyTo,
      });
    }
    if (policy.smsEnabled && ctx.accountId && ctx.prefs?.sms !== false && !input.delayMs) {
      await this.sendText(tx, input, ctx as Context & { accountId: string }, vars, policy);
    }
    return id;
  }

  /** The short-text twin of a message, for candidates who verified a number and opted in. */
  private async sendText(tx: SqlExecutor, input: SendInput, ctx: Context & { accountId: string }, vars: TemplateVars, policy: Awaited<ReturnType<typeof loadCommsPolicy>>) {
    if (!this.texts) return;
    const content = smsContent(input.category, vars);
    if (!content) return;
    const [phone] = await tx.query<{ phone: string }>(
      `SELECT phone_e164 AS phone FROM ats_candidate_phones WHERE account_id = $1 AND sms_opt_in AND verified_at IS NOT NULL`,
      [ctx.accountId],
    );
    if (!phone) return;
    const body = fitSms(content, SMS_FOOTER, 3);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_communications (id, workspace_id, candidate_id, application_id, channel, category, template_id, to_address, subject, body, status, sent_by)
       VALUES ($1,$2,$3,$4,'sms',$5,NULL,$6,$7,$8,'queued',$9)`,
      [id, input.workspaceId, ctx.candidateId, input.applicationId ?? null, input.category, phone.phone, `Text: ${input.category.replace(/_/g, ' ')}`, body, input.sentBy ?? null],
    );
    await this.texts.enqueue(tx, {
      workspaceId: input.workspaceId,
      accountId: ctx.accountId,
      communicationId: id,
      applicationId: input.applicationId ?? null,
      category: input.category,
      to: phone.phone,
      body,
      sendAt: smsSendAt(policy, input.category),
    });
  }

  async notifyCandidate(
    tx: SqlExecutor,
    accountId: string,
    notice: { workspaceId: string | null; kind: string; title: string; body?: string; actionUrl?: string | null },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO ats_candidate_notifications (id, account_id, workspace_id, kind, title, body, action_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), accountId, notice.workspaceId, notice.kind, notice.title, notice.body ?? '', notice.actionUrl ?? null],
    );
  }
}

export function emailHtml(text: string): string {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:14px;line-height:1.6;color:#111">${textToHtml(text)}</div>`;
}
