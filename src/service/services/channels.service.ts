import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthenticationError } from '../../errors/authentication-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { Logger } from '../../common/logger.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Mailer } from '../../ports/mailer.port.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { LinkSigner } from '../../recruit/programs/link-signer.js';
import { hashToken, randomToken, tokenHashEquals } from '../../security/token-hash.js';
import { readPage } from '../../http/page.js';
import { audit, json, nextNumber } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type ServiceAccess, SVC_PREFIXES, SVC_SLUGS as S, USER_NAME_SQL } from '../common.js';
import type { SlaService } from './sla.service.js';

const email = z.string().trim().email().max(200);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const channelSettingsBody = z.object({
  supportAddress: z.string().trim().email().max(200).nullable().optional(),
  inboundEnabled: z.boolean().optional(),
  ackEnabled: z.boolean().optional(),
  chatEnabled: z.boolean().optional(),
  chatGreeting: z.string().trim().min(3).max(240).optional(),
  csatEnabled: z.boolean().optional(),
});

export const inboundEmailBody = z.object({
  fromEmail: email,
  fromName: optionalText(160),
  toAddress: optionalText(200),
  subject: z.string().trim().max(200).optional(),
  text: z.string().trim().min(1).max(20_000),
  messageId: optionalText(300),
  inReplyTo: optionalText(300),
});

export const publicInboundBody = inboundEmailBody.extend({
  workspaceId: z.string().uuid().optional(),
});

export const chatStartBody = z.object({
  name: z.string().trim().min(2).max(160),
  email,
  message: z.string().trim().min(1).max(4000),
});

export const chatMessageBody = z.object({
  message: z.string().trim().min(1).max(4000),
});

export const csatBody = z.object({
  score: z.coerce.number().int().min(1).max(5),
  comment: optionalText(2000),
});

type SettingsRow = {
  supportAddress: string | null;
  inboundEnabled: boolean;
  inboundSecretHash: string | null;
  ackEnabled: boolean;
  chatEnabled: boolean;
  chatGreeting: string;
  csatEnabled: boolean;
};

type WorkspaceRef = { workspaceId: string; organizationId: string; name: string };

function cleanMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().replace(/^<|>$/g, '').slice(0, 300);
  return cleaned || null;
}

function subjectOf(subject: string | undefined): string {
  const value = (subject ?? '').trim();
  return value.length >= 3 ? value.slice(0, 200) : value ? `${value}`.padEnd(3, '.') : 'Email request';
}

function ticketNumberIn(subject: string): string | null {
  const match = subject.match(/\bTKT-\d{4}-\d+\b/i);
  return match ? match[0].toUpperCase() : null;
}

/** Email-to-ticket, the customer chat widget, and satisfaction surveys sent after a resolve. */
export class ServiceChannelsService {
  private readonly signer: LinkSigner;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
    private readonly sla: SlaService,
    private readonly mailer: Mailer,
    private readonly frontendUrl: string,
    private readonly logger: Logger,
    secret: string,
  ) {
    this.signer = new LinkSigner(secret);
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.email);
      const row = await this.ensureSettings(tx, scope.organizationId, workspaceId);
      return this.settingsView(workspaceId, row);
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof channelSettingsBody>, slug: string = S.email) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slug);
      this.access.require(scope, slug, AccessLevel.UPDATE, 'You cannot change service channels');
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const sets: string[] = ['updated_at = now()', 'updated_by = $2'];
      const values: unknown[] = [workspaceId, actor.userId];
      const set = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      };
      if (body.supportAddress !== undefined) set('support_address', body.supportAddress?.toLowerCase() ?? null);
      if (body.inboundEnabled !== undefined) set('inbound_enabled', body.inboundEnabled);
      if (body.ackEnabled !== undefined) set('ack_enabled', body.ackEnabled);
      if (body.chatEnabled !== undefined) set('chat_enabled', body.chatEnabled);
      if (body.chatGreeting !== undefined) set('chat_greeting', body.chatGreeting);
      if (body.csatEnabled !== undefined) set('csat_enabled', body.csatEnabled);
      await tx.query(`UPDATE svc_channel_settings SET ${sets.join(', ')} WHERE workspace_id = $1`, values);
      return this.settingsView(workspaceId, await this.loadSettings(tx, workspaceId));
    });
  }

  async rotateInboundSecret(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.email);
      this.access.require(scope, S.email, AccessLevel.UPDATE, 'You cannot change service channels');
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const secret = randomToken();
      await tx.query(
        `UPDATE svc_channel_settings SET inbound_secret_hash = $2, updated_at = now(), updated_by = $3 WHERE workspace_id = $1`,
        [workspaceId, hashToken(secret), actor.userId],
      );
      return { secret };
    });
  }

  async inboundLog(actor: Actor, workspaceId: string, query: { page?: unknown; pageSize?: unknown } = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.email);
      const page = query.page === undefined || query.page === '' ? null : readPage(query);
      const counted = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM svc_inbound_emails WHERE workspace_id = $1`,
        [workspaceId],
      );
      const total = counted[0]?.n ?? 0;
      const items = await tx.query(
        `SELECT e.id, e.from_email AS "fromEmail", e.from_name AS "fromName", e.subject, e.status, e.error,
                e.created_at AS "createdAt", e.ticket_id AS "ticketId", t.number AS "ticketNumber"
           FROM svc_inbound_emails e
           LEFT JOIN svc_tickets t ON t.id = e.ticket_id
          WHERE e.workspace_id = $1
          ORDER BY e.created_at DESC${page ? ' LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        items,
        total,
        page: page?.page ?? 1,
        pageSize: page?.pageSize ?? Math.max(total, 1),
        totalPages: total === 0 ? 1 : Math.ceil(total / (page?.pageSize ?? Math.max(total, 1))),
      };
    });
  }

  async recordInbound(actor: Actor, workspaceId: string, body: z.infer<typeof inboundEmailBody>) {
    const scopeOrg = await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.email);
      this.access.require(scope, S.email, AccessLevel.WRITE, 'You cannot record inbound email');
      return scope.organizationId;
    });
    return this.ingest(workspaceId, scopeOrg, body, { requireEnabled: false });
  }

  async publicInbound(secret: string | undefined, body: z.infer<typeof publicInboundBody>) {
    if (!secret) throw new AuthenticationError('INBOUND_SECRET', 'Inbound email secret is required');
    const workspace = await this.sql.read(async (tx) => {
      if (body.workspaceId) {
        const row = await this.workspaceById(tx, body.workspaceId);
        const settings = await this.loadSettings(tx, row.workspaceId);
        if (!settings.inboundEnabled || !settings.inboundSecretHash || !tokenHashEquals(settings.inboundSecretHash, hashToken(secret))) {
          throw new AuthenticationError('INBOUND_SECRET', 'Inbound email secret is not valid');
        }
        return row;
      }
      const to = body.toAddress?.toLowerCase();
      if (!to) throw new ValidationError({ toAddress: 'Send the support address the mail was delivered to' });
      const rows = await tx.query<WorkspaceRef & { secretHash: string | null; enabled: boolean }>(
        `SELECT w.id AS "workspaceId", w.organization_id AS "organizationId", w.name,
                s.inbound_secret_hash AS "secretHash", s.inbound_enabled AS enabled
           FROM svc_channel_settings s
           JOIN core_workspaces w ON w.id = s.workspace_id
          WHERE lower(s.support_address) = $1 AND w.deleted_at IS NULL`,
        [to],
      );
      const match = rows.find((row) => row.enabled && row.secretHash && tokenHashEquals(row.secretHash, hashToken(secret)));
      if (!match) throw new AuthenticationError('INBOUND_SECRET', 'Inbound email secret is not valid');
      return match;
    });
    return this.ingest(workspace.workspaceId, workspace.organizationId, body, { requireEnabled: true });
  }

  async chatDesk(actor: Actor, workspaceId: string, query: { page?: unknown; pageSize?: unknown } = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.chat);
      const settings = await this.loadSettings(tx, workspaceId);
      const page = query.page === undefined || query.page === '' ? null : readPage(query);
      const counted = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM svc_chat_sessions WHERE workspace_id = $1`,
        [workspaceId],
      );
      const total = counted[0]?.n ?? 0;
      const items = await tx.query(
        `SELECT s.id, s.visitor_name AS "visitorName", s.visitor_email AS "visitorEmail", s.status,
                s.ticket_id AS "ticketId", t.number AS "ticketNumber",
                ${USER_NAME_SQL('u')} AS "assigneeName", s.last_message_at AS "lastMessageAt", s.created_at AS "createdAt",
                (SELECT m.body FROM svc_chat_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC LIMIT 1) AS preview
           FROM svc_chat_sessions s
           LEFT JOIN svc_tickets t ON t.id = s.ticket_id
           LEFT JOIN core_users u ON u.id = s.assignee_id
          WHERE s.workspace_id = $1
          ORDER BY CASE s.status WHEN 'waiting' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, s.last_message_at DESC${page ? ' LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        chatEnabled: settings.chatEnabled,
        chatGreeting: settings.chatGreeting,
        chatPath: `/chat/${workspaceId}`,
        items,
        total,
        page: page?.page ?? 1,
        pageSize: page?.pageSize ?? Math.max(total, 1),
        totalPages: total === 0 ? 1 : Math.ceil(total / (page?.pageSize ?? Math.max(total, 1))),
      };
    });
  }

  async chatSession(actor: Actor, workspaceId: string, sessionId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.chat);
      return this.sessionView(tx, workspaceId, sessionId);
    });
  }

  async chatReply(actor: Actor, workspaceId: string, sessionId: string, body: z.infer<typeof chatMessageBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.chat);
      this.access.require(scope, S.chat, AccessLevel.WRITE, 'You cannot reply to chat');
      const session = await this.lockSession(tx, workspaceId, sessionId);
      if (session.status === 'closed') throw new ConflictError('CHAT_CLOSED', 'This chat is closed');
      await tx.query(
        `INSERT INTO svc_chat_messages (id, session_id, workspace_id, author, author_id, body) VALUES ($1,$2,$3,'agent',$4,$5)`,
        [randomUUID(), sessionId, workspaceId, actor.userId, body.message],
      );
      await tx.query(
        `UPDATE svc_chat_sessions SET status = 'active', assignee_id = coalesce(assignee_id, $2), last_message_at = now() WHERE id = $1`,
        [sessionId, actor.userId],
      );
      return this.sessionView(tx, workspaceId, sessionId);
    });
  }

  async chatClose(actor: Actor, workspaceId: string, sessionId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.chat);
      this.access.require(scope, S.chat, AccessLevel.WRITE, 'You cannot close chat');
      await this.lockSession(tx, workspaceId, sessionId);
      await tx.query(
        `UPDATE svc_chat_sessions SET status = 'closed', closed_at = coalesce(closed_at, now()), last_message_at = now() WHERE id = $1`,
        [sessionId],
      );
      await tx.query(
        `INSERT INTO svc_chat_messages (id, session_id, workspace_id, author, author_id, body) VALUES ($1,$2,$3,'system',$4,'Chat closed')`,
        [randomUUID(), sessionId, workspaceId, actor.userId],
      );
      return this.sessionView(tx, workspaceId, sessionId);
    });
  }

  async chatToTicket(actor: Actor, workspaceId: string, sessionId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.chat);
      this.access.require(scope, S.chat, AccessLevel.WRITE, 'You cannot open a ticket from chat');
      const session = await this.lockSession(tx, workspaceId, sessionId);
      if (session.ticketId) throw new ConflictError('CHAT_TICKET', 'This chat already has a ticket');
      const messages = await tx.query<{ author: string; body: string }>(
        `SELECT author, body FROM svc_chat_messages WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId],
      );
      const transcript = messages.map((row) => `${row.author}: ${row.body}`).join('\n');
      const ticket = await this.createTicket(tx, {
        organizationId: session.organizationId,
        workspaceId,
        subject: `Chat with ${session.visitorName}`.slice(0, 200),
        description: transcript.slice(0, 20_000),
        channel: 'chat',
        requesterName: session.visitorName,
        requesterEmail: session.visitorEmail,
        actorId: actor.userId,
      });
      await tx.query(`UPDATE svc_chat_sessions SET ticket_id = $2, status = CASE WHEN status = 'waiting' THEN 'active' ELSE status END WHERE id = $1`, [
        sessionId,
        ticket.id,
      ]);
      await tx.query(
        `INSERT INTO svc_chat_messages (id, session_id, workspace_id, author, author_id, body) VALUES ($1,$2,$3,'system',$4,$5)`,
        [randomUUID(), sessionId, workspaceId, actor.userId, `Opened ticket ${ticket.number}`],
      );
      return { ...(await this.sessionView(tx, workspaceId, sessionId)), ticketId: ticket.id, ticketNumber: ticket.number };
    });
  }

  async publicChatHome(workspaceId: string) {
    return this.sql.read(async (tx) => {
      const workspace = await this.requireChat(tx, workspaceId);
      const settings = await this.loadSettings(tx, workspaceId);
      return { workspace: { name: workspace.name }, greeting: settings.chatGreeting };
    });
  }

  async publicChatStart(workspaceId: string, body: z.infer<typeof chatStartBody>) {
    return this.sql.run(async (tx) => {
      const workspace = await this.requireChat(tx, workspaceId);
      const token = randomToken();
      const id = randomUUID();
      await tx.query(
        `INSERT INTO svc_chat_sessions (id, workspace_id, organization_id, visitor_name, visitor_email, token_hash, status)
         VALUES ($1,$2,$3,$4,$5,$6,'waiting')`,
        [id, workspaceId, workspace.organizationId, body.name, body.email.toLowerCase(), hashToken(token)],
      );
      await tx.query(
        `INSERT INTO svc_chat_messages (id, session_id, workspace_id, author, body) VALUES ($1,$2,$3,'visitor',$4)`,
        [randomUUID(), id, workspaceId, body.message],
      );
      return { token, session: await this.publicSessionView(tx, id) };
    });
  }

  async publicChatSession(workspaceId: string, token: string) {
    return this.sql.read(async (tx) => {
      await this.requireChat(tx, workspaceId);
      const sessionId = await this.sessionIdForToken(tx, workspaceId, token);
      return this.publicSessionView(tx, sessionId);
    });
  }

  async publicChatMessage(workspaceId: string, token: string, body: z.infer<typeof chatMessageBody>) {
    return this.sql.run(async (tx) => {
      await this.requireChat(tx, workspaceId);
      const sessionId = await this.sessionIdForToken(tx, workspaceId, token);
      const session = await this.lockSession(tx, workspaceId, sessionId);
      if (session.status === 'closed') throw new ConflictError('CHAT_CLOSED', 'This chat is closed');
      await tx.query(
        `INSERT INTO svc_chat_messages (id, session_id, workspace_id, author, body) VALUES ($1,$2,$3,'visitor',$4)`,
        [randomUUID(), sessionId, workspaceId, body.message],
      );
      await tx.query(
        `UPDATE svc_chat_sessions SET status = CASE WHEN status = 'closed' THEN status ELSE status END, last_message_at = now() WHERE id = $1`,
        [sessionId],
      );
      return this.publicSessionView(tx, sessionId);
    });
  }

  async csatDesk(actor: Actor, workspaceId: string, query: { page?: unknown; pageSize?: unknown } = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.csat);
      const settings = await this.loadSettings(tx, workspaceId);
      const page = query.page === undefined || query.page === '' ? null : readPage(query);
      const counted = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM svc_csat_surveys WHERE workspace_id = $1`,
        [workspaceId],
      );
      const total = counted[0]?.n ?? 0;
      const items = await tx.query(
        `SELECT s.id, s.ticket_id AS "ticketId", t.number AS "ticketNumber", t.subject, s.email, s.status, s.score, s.comment,
                s.sent_at AS "sentAt", s.responded_at AS "respondedAt", s.error
           FROM svc_csat_surveys s
           JOIN svc_tickets t ON t.id = s.ticket_id
          WHERE s.workspace_id = $1
          ORDER BY s.created_at DESC${page ? ' LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      const summary = (
        await tx.query<{ responses: number; average: number | null }>(
          `SELECT count(score)::int AS responses, round(avg(score)::numeric, 2)::float AS average
             FROM svc_csat_surveys WHERE workspace_id = $1 AND status = 'responded'`,
          [workspaceId],
        )
      )[0];
      return {
        csatEnabled: settings.csatEnabled,
        responses: summary?.responses ?? 0,
        average: summary?.average ?? null,
        items,
        total,
        page: page?.page ?? 1,
        pageSize: page?.pageSize ?? Math.max(total, 1),
        totalPages: total === 0 ? 1 : Math.ceil(total / (page?.pageSize ?? Math.max(total, 1))),
      };
    });
  }

  async sendCsat(actor: Actor, workspaceId: string, ticketId: string) {
    const scope = await this.sql.read(async (tx) => {
      const next = await this.access.scope(tx, actor, workspaceId, S.csat);
      this.access.require(next, S.csat, AccessLevel.WRITE, 'You cannot send a satisfaction survey');
      return next;
    });
    return this.dispatchCsat(workspaceId, ticketId, scope.userId, true);
  }

  async afterTicketChange(workspaceId: string, ticket: { id: string; status: string; channel?: string; requesterEmail?: string | null; number?: string; subject?: string }, reply?: { body: string; internal: boolean }) {
    if (reply && !reply.internal && ticket.channel === 'email' && ticket.requesterEmail) {
      await this.mailTicketReply(workspaceId, ticket, reply.body);
    }
    if (ticket.status === 'resolved' || ticket.status === 'closed') {
      await this.dispatchCsat(workspaceId, ticket.id, null, false);
    }
  }

  async publicCsat(token: string) {
    const surveyId = this.signer.verify('svc-csat', token);
    if (!surveyId) throw new NotFoundError('Survey');
    return this.sql.read(async (tx) => {
      const row = await this.surveyRow(tx, surveyId);
      return {
        ticketNumber: row.ticketNumber,
        subject: row.subject,
        workspaceName: row.workspaceName,
        responded: row.status === 'responded',
        score: row.score,
      };
    });
  }

  async publicCsatSubmit(token: string, body: z.infer<typeof csatBody>) {
    const surveyId = this.signer.verify('svc-csat', token);
    if (!surveyId) throw new NotFoundError('Survey');
    return this.sql.run(async (tx) => {
      const row = await this.surveyRow(tx, surveyId, true);
      if (row.status === 'responded' || row.satisfaction !== null) {
        throw new ConflictError('SVC_TICKET_RATED', 'This ticket already has a rating');
      }
      if (!['resolved', 'closed'].includes(row.ticketStatus)) {
        throw new ConflictError('SVC_TICKET_OPEN', 'Rate the ticket after it is resolved');
      }
      await tx.query(
        `UPDATE svc_tickets SET satisfaction = $2, satisfaction_comment = $3, updated_at = now() WHERE id = $1`,
        [row.ticketId, body.score, body.comment ?? null],
      );
      await tx.query(
        `UPDATE svc_csat_surveys SET status = 'responded', score = $2, comment = $3, responded_at = now() WHERE id = $1`,
        [surveyId, body.score, body.comment ?? null],
      );
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'rating',$4,$5,NULL)`,
        [randomUUID(), row.ticketId, row.workspaceId, body.comment ?? null, json({ satisfaction: body.score, source: 'csat' })],
      );
      return { responded: true, score: body.score, ticketNumber: row.ticketNumber };
    });
  }

  private async ingest(
    workspaceId: string,
    organizationId: string,
    body: z.infer<typeof inboundEmailBody>,
    opts: { requireEnabled: boolean },
  ) {
    const prepared = await this.sql.run(async (tx) => {
      await this.assertService(tx, workspaceId);
      const settings = await this.ensureSettings(tx, organizationId, workspaceId);
      if (opts.requireEnabled && !settings.inboundEnabled) throw new NotFoundError('Inbound email');
      const messageId = cleanMessageId(body.messageId);
      if (messageId) {
        const existing = (
          await tx.query<{ id: string; ticketId: string | null; status: string }>(
            `SELECT id, ticket_id AS "ticketId", status FROM svc_inbound_emails WHERE workspace_id = $1 AND message_id = $2`,
            [workspaceId, messageId],
          )
        )[0];
        if (existing) return { duplicate: true as const, id: existing.id, ticketId: existing.ticketId, status: 'duplicate' as const };
      }
      const fromEmail = body.fromEmail.toLowerCase();
      const subject = subjectOf(body.subject);
      const ticketId = await this.matchTicket(tx, workspaceId, subject, cleanMessageId(body.inReplyTo), fromEmail);
      const inboundId = randomUUID();
      if (ticketId) {
        const current = (
          await tx.query<{ status: string; number: string }>(
            `SELECT status, number FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
            [ticketId, workspaceId],
          )
        )[0];
        if (!current || current.status === 'closed') {
          await tx.query(
            `INSERT INTO svc_inbound_emails (id, workspace_id, message_id, in_reply_to, from_email, from_name, to_address, subject, body, ticket_id, status, error)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'rejected',$11)`,
            [inboundId, workspaceId, messageId, cleanMessageId(body.inReplyTo), fromEmail, body.fromName ?? null, body.toAddress ?? null, subject, body.text, ticketId, 'Ticket is closed'],
          );
          return { duplicate: false as const, id: inboundId, ticketId, number: current?.number ?? null, status: 'rejected' as const, ack: false, created: false };
        }
        await tx.query(
          `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
           VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
          [randomUUID(), ticketId, workspaceId, body.text, json({ source: 'email', from: fromEmail, messageId })],
        );
        if (current.status === 'pending' || current.status === 'resolved') {
          await tx.query(`UPDATE svc_tickets SET status = 'open', resolved_at = NULL, paused_at = NULL, updated_at = now() WHERE id = $1`, [ticketId]);
        } else {
          await tx.query(`UPDATE svc_tickets SET updated_at = now() WHERE id = $1`, [ticketId]);
        }
        await tx.query(
          `INSERT INTO svc_inbound_emails (id, workspace_id, message_id, in_reply_to, from_email, from_name, to_address, subject, body, ticket_id, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'replied')`,
          [inboundId, workspaceId, messageId, cleanMessageId(body.inReplyTo), fromEmail, body.fromName ?? null, body.toAddress ?? null, subject, body.text, ticketId],
        );
        return { duplicate: false as const, id: inboundId, ticketId, number: current.number, status: 'replied' as const, ack: false, created: false };
      }

      const ticket = await this.createTicket(tx, {
        organizationId,
        workspaceId,
        subject,
        description: body.text,
        channel: 'email',
        requesterName: body.fromName ?? fromEmail,
        requesterEmail: fromEmail,
        actorId: null,
      });
      await tx.query(
        `INSERT INTO svc_inbound_emails (id, workspace_id, message_id, in_reply_to, from_email, from_name, to_address, subject, body, ticket_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'created')`,
        [inboundId, workspaceId, messageId, cleanMessageId(body.inReplyTo), fromEmail, body.fromName ?? null, body.toAddress ?? null, subject, body.text, ticket.id],
      );
      await audit(tx, {
        organizationId,
        workspaceId,
        actor: { type: 'system', id: null },
        entity: 'svc_ticket',
        entityId: ticket.id,
        entityRef: ticket.number,
        action: 'email_created',
        data: { email: fromEmail },
      });
      return {
        duplicate: false as const,
        id: inboundId,
        ticketId: ticket.id,
        number: ticket.number,
        status: 'created' as const,
        ack: settings.ackEnabled,
        created: true,
        supportAddress: settings.supportAddress,
      };
    });

    if (!prepared.duplicate && prepared.created && prepared.ack && body.fromEmail) {
      await this.safeSend({
        to: body.fromEmail.toLowerCase(),
        subject: `We received ${prepared.number}: ${subjectOf(body.subject)}`,
        text: `Thanks, we opened ticket ${prepared.number}.\n\nReply to this email to add more detail.\n`,
        ...(prepared.supportAddress ? { replyTo: prepared.supportAddress } : {}),
      });
    }
    return { id: prepared.id, ticketId: prepared.ticketId, ticketNumber: prepared.number ?? null, status: prepared.status, duplicate: prepared.duplicate };
  }

  private async matchTicket(tx: SqlExecutor, workspaceId: string, subject: string, inReplyTo: string | null, fromEmail: string) {
    if (inReplyTo) {
      const prior = (
        await tx.query<{ ticketId: string | null }>(
          `SELECT ticket_id AS "ticketId" FROM svc_inbound_emails
            WHERE workspace_id = $1 AND message_id = $2 AND ticket_id IS NOT NULL
            ORDER BY created_at DESC LIMIT 1`,
          [workspaceId, inReplyTo],
        )
      )[0];
      if (prior?.ticketId) return prior.ticketId;
    }
    const number = ticketNumberIn(subject);
    if (!number) return null;
    const ticket = (
      await tx.query<{ id: string; requesterEmail: string | null }>(
        `SELECT id, requester_email AS "requesterEmail" FROM svc_tickets
          WHERE workspace_id = $1 AND number = $2 AND deleted_at IS NULL`,
        [workspaceId, number],
      )
    )[0];
    if (!ticket) return null;
    if (ticket.requesterEmail && ticket.requesterEmail !== fromEmail) return null;
    return ticket.id;
  }

  private async createTicket(
    tx: SqlExecutor,
    input: {
      organizationId: string;
      workspaceId: string;
      subject: string;
      description: string;
      channel: 'email' | 'chat';
      requesterName: string;
      requesterEmail: string;
      actorId: string | null;
    },
  ) {
    const contact = (
      await tx.query<{ id: string; companyId: string | null }>(
        `SELECT id, company_id AS "companyId" FROM crm_contacts
          WHERE workspace_id = $1 AND deleted_at IS NULL AND lower(email) = $2 LIMIT 1`,
        [input.workspaceId, input.requesterEmail],
      )
    )[0];
    const targets = await this.sla.targetsFor(tx, input.workspaceId, 'normal', contact?.companyId ?? null, null);
    const id = randomUUID();
    const number = await nextNumber(tx, input.organizationId, 'svc_ticket', SVC_PREFIXES);
    await tx.query(
      `INSERT INTO svc_tickets (id, organization_id, workspace_id, number, subject, description, status, priority, channel,
                                company_id, contact_id, requester_name, requester_email, sla_policy_id,
                                first_response_due_at, resolution_due_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,'new','normal',$7,$8,$9,$10,$11,$12,
               now() + make_interval(mins => $13), now() + make_interval(mins => $14), $15)`,
      [
        id, input.organizationId, input.workspaceId, number, input.subject, input.description, input.channel,
        contact?.companyId ?? null, contact?.id ?? null, input.requesterName, input.requesterEmail, targets.policyId,
        targets.firstResponseMinutes, targets.resolutionMinutes, input.actorId,
      ],
    );
    await tx.query(
      `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
       VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
      [randomUUID(), id, input.workspaceId, input.description, json({ source: input.channel })],
    );
    return { id, number };
  }

  private async dispatchCsat(workspaceId: string, ticketId: string, actorId: string | null, force: boolean) {
    const job = await this.sql.run(async (tx) => {
      const settings = await this.loadSettings(tx, workspaceId);
      const ticket = (
        await tx.query<{
          id: string;
          number: string;
          subject: string;
          status: string;
          satisfaction: number | null;
          requesterEmail: string | null;
          contactId: string | null;
        }>(
          `SELECT id, number, subject, status, satisfaction, requester_email AS "requesterEmail", contact_id AS "contactId"
             FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [ticketId, workspaceId],
        )
      )[0];
      if (!ticket) throw new NotFoundError('Ticket', ticketId);
      if (!['resolved', 'closed'].includes(ticket.status)) {
        if (force) throw new ConflictError('SVC_TICKET_OPEN', 'Send the survey after the ticket is resolved');
        return null;
      }
      if (ticket.satisfaction !== null) {
        if (force) throw new ConflictError('SVC_TICKET_RATED', 'This ticket already has a rating');
        return null;
      }
      if (!settings.csatEnabled && !force) return null;
      const existing = (
        await tx.query<{ id: string; status: string }>(`SELECT id, status FROM svc_csat_surveys WHERE ticket_id = $1`, [ticketId])
      )[0];
      if (existing && existing.status === 'responded') return null;
      if (existing && existing.status === 'sent' && !force) return null;
      if (!ticket.requesterEmail) {
        if (force) throw new ValidationError({ email: 'This ticket has no requester email' });
        return null;
      }
      if (ticket.contactId) {
        const contact = (
          await tx.query<{ doNotEmail: boolean }>(`SELECT do_not_email AS "doNotEmail" FROM crm_contacts WHERE id = $1`, [ticket.contactId])
        )[0];
        if (contact?.doNotEmail) {
          if (force) throw new ConflictError('CSAT_OPTED_OUT', 'This contact asked not to receive email');
          return null;
        }
      }
      const surveyId = existing?.id ?? randomUUID();
      if (existing) {
        await tx.query(`UPDATE svc_csat_surveys SET status = 'pending', email = $2, error = NULL WHERE id = $1`, [surveyId, ticket.requesterEmail]);
      } else {
        await tx.query(
          `INSERT INTO svc_csat_surveys (id, workspace_id, ticket_id, email, status) VALUES ($1,$2,$3,$4,'pending')`,
          [surveyId, workspaceId, ticketId, ticket.requesterEmail],
        );
      }
      return { surveyId, email: ticket.requesterEmail, number: ticket.number, subject: ticket.subject, actorId };
    });
    if (!job) return { sent: false };
    const link = `${this.frontendUrl.replace(/\/$/, '')}/csat/${this.signer.sign('svc-csat', job.surveyId)}`;
    try {
      await this.mailer.send({
        to: job.email,
        subject: `How did we do on ${job.number}?`,
        text: `Your ticket ${job.number} (${job.subject}) is resolved.\n\nTell us how we did:\n${link}\n`,
      });
      await this.sql.run(async (tx) => {
        await tx.query(`UPDATE svc_csat_surveys SET status = 'sent', sent_at = now(), error = NULL WHERE id = $1`, [job.surveyId]);
      });
      return { sent: true, surveyId: job.surveyId };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Mail failed';
      this.logger.error({ err: message, ticketId }, 'csat survey mail failed');
      await this.sql.run(async (tx) => {
        await tx.query(`UPDATE svc_csat_surveys SET status = 'failed', error = $2 WHERE id = $1`, [job.surveyId, message.slice(0, 500)]);
      });
      if (force) throw error;
      return { sent: false };
    }
  }

  private async mailTicketReply(
    workspaceId: string,
    ticket: { number?: string; subject?: string; requesterEmail?: string | null },
    body: string,
  ) {
    if (!ticket.requesterEmail || !ticket.number) return;
    const settings = await this.sql.read((tx) => this.loadSettings(tx, workspaceId));
    await this.safeSend({
      to: ticket.requesterEmail,
      subject: `Re: [${ticket.number}] ${ticket.subject ?? 'Your ticket'}`,
      text: `${body}\n\nReply to this email to continue the conversation. Include ${ticket.number} in the subject.\n`,
      ...(settings.supportAddress ? { replyTo: settings.supportAddress } : {}),
    });
  }

  private async safeSend(message: { to: string; subject: string; text: string; replyTo?: string }) {
    try {
      await this.mailer.send(message);
    } catch (error) {
      this.logger.error({ err: error instanceof Error ? error.message : String(error), to: message.to }, 'service mail failed');
    }
  }

  private async ensureSettings(tx: SqlExecutor, organizationId: string, workspaceId: string): Promise<SettingsRow> {
    await tx.query(
      `INSERT INTO svc_channel_settings (workspace_id, organization_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [workspaceId, organizationId],
    );
    return this.loadSettings(tx, workspaceId);
  }

  private async loadSettings(tx: SqlExecutor, workspaceId: string): Promise<SettingsRow> {
    const row = (
      await tx.query<SettingsRow>(
        `SELECT support_address AS "supportAddress", inbound_enabled AS "inboundEnabled", inbound_secret_hash AS "inboundSecretHash",
                ack_enabled AS "ackEnabled", chat_enabled AS "chatEnabled", chat_greeting AS "chatGreeting", csat_enabled AS "csatEnabled"
           FROM svc_channel_settings WHERE workspace_id = $1`,
        [workspaceId],
      )
    )[0];
    return (
      row ?? {
        supportAddress: null,
        inboundEnabled: false,
        inboundSecretHash: null,
        ackEnabled: false,
        chatEnabled: false,
        chatGreeting: 'Hi, how can we help?',
        csatEnabled: true,
      }
    );
  }

  private settingsView(workspaceId: string, row: SettingsRow) {
    return {
      supportAddress: row.supportAddress,
      inboundEnabled: row.inboundEnabled,
      inboundSecretSet: Boolean(row.inboundSecretHash),
      ackEnabled: row.ackEnabled,
      chatEnabled: row.chatEnabled,
      chatGreeting: row.chatGreeting,
      csatEnabled: row.csatEnabled,
      chatPath: `/chat/${workspaceId}`,
      inboundPath: '/api/v1/public/service/inbound',
    };
  }

  private async workspaceById(tx: SqlExecutor, workspaceId: string): Promise<WorkspaceRef> {
    const row = (
      await tx.query<WorkspaceRef>(
        `SELECT id AS "workspaceId", organization_id AS "organizationId", name FROM core_workspaces WHERE id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      )
    )[0];
    if (!row?.organizationId) throw new NotFoundError('Workspace', workspaceId);
    return row;
  }

  private async assertService(tx: SqlExecutor, workspaceId: string) {
    const { requireProductOrOpen } = await import('../../platform/module-access.js');
    await requireProductOrOpen(tx, workspaceId, 'svc', 'Service');
  }

  private async requireChat(tx: SqlExecutor, workspaceId: string) {
    const workspace = await this.workspaceById(tx, workspaceId);
    await this.assertService(tx, workspaceId);
    const settings = await this.loadSettings(tx, workspaceId);
    if (!settings.chatEnabled) throw new NotFoundError('Chat');
    return workspace;
  }

  private async lockSession(tx: SqlExecutor, workspaceId: string, sessionId: string) {
    const row = (
      await tx.query<{ id: string; status: string; ticketId: string | null; organizationId: string; visitorName: string; visitorEmail: string }>(
        `SELECT id, status, ticket_id AS "ticketId", organization_id AS "organizationId", visitor_name AS "visitorName", visitor_email AS "visitorEmail"
           FROM svc_chat_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [sessionId, workspaceId],
      )
    )[0];
    if (!row) throw new NotFoundError('Chat', sessionId);
    return row;
  }

  private async sessionIdForToken(tx: SqlExecutor, workspaceId: string, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new NotFoundError('Chat');
    const row = (
      await tx.query<{ id: string }>(`SELECT id FROM svc_chat_sessions WHERE workspace_id = $1 AND token_hash = $2`, [workspaceId, hashToken(token)])
    )[0];
    if (!row) throw new NotFoundError('Chat');
    return row.id;
  }

  private async sessionView(tx: SqlExecutor, workspaceId: string, sessionId: string) {
    const session = (
      await tx.query(
        `SELECT s.id, s.visitor_name AS "visitorName", s.visitor_email AS "visitorEmail", s.status, s.ticket_id AS "ticketId",
                t.number AS "ticketNumber", ${USER_NAME_SQL('u')} AS "assigneeName", s.created_at AS "createdAt"
           FROM svc_chat_sessions s
           LEFT JOIN svc_tickets t ON t.id = s.ticket_id
           LEFT JOIN core_users u ON u.id = s.assignee_id
          WHERE s.id = $1 AND s.workspace_id = $2`,
        [sessionId, workspaceId],
      )
    )[0];
    if (!session) throw new NotFoundError('Chat', sessionId);
    const messages = await tx.query(
      `SELECT m.id, m.author, m.body, m.created_at AS "createdAt", ${USER_NAME_SQL('u')} AS "authorName"
         FROM svc_chat_messages m LEFT JOIN core_users u ON u.id = m.author_id
        WHERE m.session_id = $1 ORDER BY m.created_at, m.id`,
      [sessionId],
    );
    return { ...session, messages };
  }

  private async publicSessionView(tx: SqlExecutor, sessionId: string) {
    const session = (
      await tx.query<{ status: string; visitorName: string }>(
        `SELECT status, visitor_name AS "visitorName" FROM svc_chat_sessions WHERE id = $1`,
        [sessionId],
      )
    )[0];
    if (!session) throw new NotFoundError('Chat');
    const messages = await tx.query(
      `SELECT id, author, body, created_at AS "createdAt" FROM svc_chat_messages WHERE session_id = $1 ORDER BY created_at, id`,
      [sessionId],
    );
    return { status: session.status, visitorName: session.visitorName, messages };
  }

  private async surveyRow(tx: SqlExecutor, surveyId: string, lock = false) {
    const row = (
      await tx.query<{
        ticketId: string;
        workspaceId: string;
        status: string;
        score: number | null;
        ticketNumber: string;
        subject: string;
        ticketStatus: string;
        satisfaction: number | null;
        workspaceName: string;
      }>(
        `SELECT s.ticket_id AS "ticketId", s.workspace_id AS "workspaceId", s.status, s.score,
                t.number AS "ticketNumber", t.subject, t.status AS "ticketStatus", t.satisfaction,
                w.name AS "workspaceName"
           FROM svc_csat_surveys s
           JOIN svc_tickets t ON t.id = s.ticket_id
           JOIN core_workspaces w ON w.id = s.workspace_id
          WHERE s.id = $1 ${lock ? 'FOR UPDATE OF s' : ''}`,
        [surveyId],
      )
    )[0];
    if (!row) throw new NotFoundError('Survey');
    return row;
  }
}
