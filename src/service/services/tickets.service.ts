import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { contains, json, nextNumber, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import {
  CHANNELS,
  CLOCK_SQL,
  PRIORITIES,
  type Priority,
  RESOLUTION_SLA_SQL,
  RESPONSE_SLA_SQL,
  type ServiceAccess,
  type ServiceScope,
  SVC_PREFIXES,
  SVC_SLUGS as S,
  svcAudit,
  textList,
  TICKET_STATUSES,
  type TicketStatus,
  USER_NAME_SQL,
} from '../common.js';
import type { SlaService } from './sla.service.js';
import { ticketWork } from './work.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const uuid = z.string().uuid().nullable().optional();

export const ticketBody = z
  .object({
    subject: z.string().trim().min(3).max(200),
    description: text(20_000),
    priority: z.enum(PRIORITIES).default('normal'),
    channel: z.enum(CHANNELS).default('email'),
    category: text(80),
    tags: z.array(z.string().max(40)).max(20).optional(),
    companyId: uuid,
    contactId: uuid,
    requesterName: text(160),
    requesterEmail: z.string().trim().email().max(200).nullable().optional(),
    assigneeId: uuid,
    salesOrderId: uuid,
    itemId: uuid,
    slaPolicyId: uuid,
  })
  .refine((b) => b.companyId || b.contactId || b.requesterEmail || b.requesterName, {
    message: 'Pick a customer or enter who raised the ticket',
    path: ['companyId'],
  });

export const ticketPatch = z.object({
  subject: z.string().trim().min(3).max(200).optional(),
  description: text(20_000),
  priority: z.enum(PRIORITIES).optional(),
  category: text(80),
  tags: z.array(z.string().max(40)).max(20).optional(),
  companyId: uuid,
  contactId: uuid,
  requesterName: text(160),
  requesterEmail: z.string().trim().email().max(200).nullable().optional(),
  assigneeId: uuid,
  salesOrderId: uuid,
  itemId: uuid,
  slaPolicyId: uuid,
});

export const replyBody = z.object({
  body: z.string().trim().min(1).max(20_000),
  internal: z.boolean().default(false),
  status: z.enum(TICKET_STATUSES).optional(),
});
export const statusBody = z.object({ status: z.enum(TICKET_STATUSES), note: text(4000) });
export const ratingBody = z.object({ satisfaction: z.coerce.number().int().min(1).max(5), comment: text(2000) });
export const articleLinkBody = z.object({ articleId: z.string().uuid() });

export const ticketListQuery = z.object({
  view: z.enum(['mine', 'unassigned', 'active', 'new', 'open', 'pending', 'breached', 'at_risk', 'resolved', 'closed', 'all']).optional(),
  priority: z.enum(PRIORITIES).optional(),
  assigneeId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  category: z.string().trim().max(80).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const lookupQuery = z.object({ q: z.string().trim().max(200).optional(), companyId: z.string().uuid().optional() });

type TicketRow = {
  id: string;
  number: string;
  status: TicketStatus;
  priority: Priority;
  companyId: string | null;
  assigneeId: string | null;
  slaPolicyId: string | null;
};

const PRIORITY_RANK = `array_position(ARRAY['urgent','high','normal','low'], t.priority)`;

/** Service desk tickets: the queue, the conversation, and the SLA clock. */
export class TicketsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
    private readonly sla: SlaService,
  ) {}

  // ---- queue

  async tickets(actor: Actor, workspaceId: string, query: z.infer<typeof ticketListQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['t.workspace_id = $1', 't.deleted_at IS NULL'];
      const view = query.view ?? 'active';
      if (view === 'mine') where.push(`t.assignee_id = ${p.add(actor.userId)} AND t.status IN ('new','open','pending')`);
      else if (view === 'unassigned') where.push(`t.assignee_id IS NULL AND t.status IN ('new','open','pending')`);
      else if (view === 'active') where.push(`t.status IN ('new','open','pending')`);
      else if (view === 'breached') where.push(`t.status IN ('new','open','pending') AND (${RESPONSE_SLA_SQL('t')} = 'breached' OR ${RESOLUTION_SLA_SQL('t')} = 'breached')`);
      else if (view === 'at_risk') where.push(`t.status IN ('new','open','pending') AND (${RESPONSE_SLA_SQL('t')} = 'at_risk' OR ${RESOLUTION_SLA_SQL('t')} = 'at_risk')`);
      else if (view !== 'all') where.push(`t.status = ${p.add(view)}`);
      if (query.priority) where.push(`t.priority = ${p.add(query.priority)}`);
      if (query.assigneeId) where.push(`t.assignee_id = ${p.add(query.assigneeId)}`);
      if (query.companyId) where.push(`t.company_id = ${p.add(query.companyId)}`);
      if (query.category) where.push(`lower(t.category) = lower(${p.add(query.category)})`);
      if (query.q) {
        const term = p.add(contains(query.q));
        where.push(`(t.number ILIKE ${term} OR t.subject ILIKE ${term} OR c.name ILIKE ${term} OR t.requester_email ILIKE ${term}
                     OR t.requester_name ILIKE ${term} OR ${p.add(query.q.toLowerCase())} = ANY(t.tags))`);
      }
      const from = `svc_tickets t LEFT JOIN crm_companies c ON c.id = t.company_id
                    LEFT JOIN crm_contacts ct ON ct.id = t.contact_id
                    LEFT JOIN core_users a ON a.id = t.assignee_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT t.id, t.number, t.subject, t.status, t.priority, t.channel, t.category, t.tags,
                t.company_id AS "companyId", c.name AS "customerName",
                coalesce(nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), ''), t.requester_name, t.requester_email) AS "requester",
                t.assignee_id AS "assigneeId", ${USER_NAME_SQL('a')} AS "assigneeName",
                t.first_response_due_at AS "firstResponseDueAt", t.resolution_due_at AS "resolutionDueAt",
                ${RESPONSE_SLA_SQL('t')} AS "responseSla", ${RESOLUTION_SLA_SQL('t')} AS "resolutionSla",
                (SELECT max(e.created_at) FROM svc_ticket_events e WHERE e.ticket_id = t.id AND e.kind IN ('reply','note')) AS "lastActivityAt",
                (SELECT count(*) FROM svc_ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'reply')::int AS replies,
                t.created_at AS "createdAt", t.updated_at AS "updatedAt"
           FROM ${from}
          ORDER BY (t.status IN ('new','open','pending')) DESC, ${PRIORITY_RANK},
                   least(CASE WHEN t.first_responded_at IS NULL THEN t.first_response_due_at END, t.resolution_due_at) NULLS LAST,
                   t.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [counts] = await tx.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE t.status IN ('new','open','pending'))::int AS active,
                count(*) FILTER (WHERE t.status IN ('new','open','pending') AND t.assignee_id = $2)::int AS mine,
                count(*) FILTER (WHERE t.status IN ('new','open','pending') AND t.assignee_id IS NULL)::int AS unassigned,
                count(*) FILTER (WHERE t.status IN ('new','open','pending')
                                   AND (${RESPONSE_SLA_SQL('t')} = 'breached' OR ${RESOLUTION_SLA_SQL('t')} = 'breached'))::int AS breached,
                count(*) FILTER (WHERE t.status IN ('new','open','pending')
                                   AND (${RESPONSE_SLA_SQL('t')} = 'at_risk' OR ${RESOLUTION_SLA_SQL('t')} = 'at_risk'))::int AS "atRisk",
                count(*) FILTER (WHERE t.status = 'pending')::int AS pending
           FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL`,
        [workspaceId, actor.userId],
      );
      return { counts, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async ticket(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      return this.load(tx, scope, id);
    });
  }

  private async load(tx: SqlExecutor, scope: ServiceScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { companyId: string | null }>(
      `SELECT t.id, t.number, t.subject, t.description, t.status, t.priority, t.channel, t.category, t.tags,
              t.company_id AS "companyId", c.name AS "customerName", c.email AS "customerEmail", c.phone_number AS "customerPhone",
              t.contact_id AS "contactId", nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), '') AS "contactName",
              ct.email AS "contactEmail", ct.phone AS "contactPhone",
              t.requester_name AS "requesterName", t.requester_email AS "requesterEmail",
              t.assignee_id AS "assigneeId", ${USER_NAME_SQL('a')} AS "assigneeName",
              t.sales_order_id AS "salesOrderId", o.number AS "salesOrderNumber", o.status AS "salesOrderStatus",
              t.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
              t.sla_policy_id AS "slaPolicyId", sp.name AS "slaPolicyName",
              t.first_response_due_at AS "firstResponseDueAt", t.resolution_due_at AS "resolutionDueAt",
              t.first_responded_at AS "firstRespondedAt", t.resolved_at AS "resolvedAt", t.closed_at AS "closedAt",
              t.paused_at AS "pausedAt", t.paused_minutes AS "pausedMinutes",
              ${RESPONSE_SLA_SQL('t')} AS "responseSla", ${RESOLUTION_SLA_SQL('t')} AS "resolutionSla",
              extract(epoch FROM (t.resolution_due_at - ${CLOCK_SQL('t')}))::int AS "resolutionSecondsLeft",
              t.satisfaction, t.satisfaction_comment AS "satisfactionComment",
              t.created_by AS "createdBy", ${USER_NAME_SQL('cb')} AS "createdByName", t.created_at AS "createdAt", t.updated_at AS "updatedAt"
         FROM svc_tickets t
         LEFT JOIN crm_companies c ON c.id = t.company_id
         LEFT JOIN crm_contacts ct ON ct.id = t.contact_id
         LEFT JOIN core_users a ON a.id = t.assignee_id
         LEFT JOIN core_users cb ON cb.id = t.created_by
         LEFT JOIN sls_orders o ON o.id = t.sales_order_id
         LEFT JOIN scm_items i ON i.id = t.item_id
         LEFT JOIN svc_sla_policies sp ON sp.id = t.sla_policy_id
        WHERE t.id = $1 AND t.workspace_id = $2 AND t.deleted_at IS NULL`,
      [id, scope.workspaceId],
    );
    const ticket = rows[0];
    if (!ticket) throw new NotFoundError('Ticket', id);
    const events = await tx.query(
      `SELECT e.id, e.kind, e.body, e.data, e.author_id AS "authorId", ${USER_NAME_SQL('u')} AS "authorName", e.created_at AS "createdAt"
         FROM svc_ticket_events e LEFT JOIN core_users u ON u.id = e.author_id
        WHERE e.ticket_id = $1 ORDER BY e.created_at, e.id`,
      [id],
    );
    const articles = await tx.query(
      `SELECT k.id, k.title, k.summary, k.visibility, k.status FROM svc_ticket_articles l JOIN svc_kb_articles k ON k.id = l.article_id
        WHERE l.ticket_id = $1 AND k.deleted_at IS NULL ORDER BY l.created_at`,
      [id],
    );
    const related = ticket.companyId
      ? await tx.query(
        `SELECT x.id, x.number, x.subject, x.status, x.priority, x.created_at AS "createdAt"
           FROM svc_tickets x WHERE x.company_id = $1 AND x.id <> $2 AND x.deleted_at IS NULL
          ORDER BY (x.status IN ('new','open','pending')) DESC, x.created_at DESC LIMIT 6`,
        [ticket.companyId, id],
      )
      : [];
    const account = ticket.companyId
      ? (await tx.query<Record<string, number | string>>(
        `SELECT coalesce((SELECT upper(s.base_currency) FROM scm_settings s WHERE s.workspace_id = $2), 'USD') AS currency,
                (SELECT count(*) FROM svc_tickets x WHERE x.company_id = $1 AND x.deleted_at IS NULL AND x.status IN ('new','open','pending'))::int AS "openTickets",
                (SELECT count(*) FROM svc_tickets x WHERE x.company_id = $1 AND x.deleted_at IS NULL AND x.created_at > now() - interval '90 days')::int AS "tickets90",
                (SELECT round(avg(x.satisfaction)::numeric, 1) FROM svc_tickets x WHERE x.company_id = $1 AND x.satisfaction IS NOT NULL)::float AS csat,
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = $1 AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS outstanding`,
        [ticket.companyId, scope.workspaceId],
      ))[0] ?? null
      : null;
    return {
      ...ticket,
      events,
      articles,
      related,
      account,
      ...(await ticketWork(tx, id)),
      canEdit: this.access.can(scope, S.tickets, AccessLevel.WRITE),
      canDelete: this.access.can(scope, S.tickets, AccessLevel.DELETE),
    };
  }

  // ---- create / edit

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof ticketBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const refs = await this.checkRefs(tx, workspaceId, body);
      const targets = await this.sla.targetsFor(tx, workspaceId, body.priority, refs.companyId, body.slaPolicyId ?? null);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'svc_ticket', SVC_PREFIXES);
      await tx.query(
        `INSERT INTO svc_tickets (id, organization_id, workspace_id, number, subject, description, status, priority, channel, category, tags,
                                  company_id, contact_id, requester_name, requester_email, assignee_id, sales_order_id, item_id, sla_policy_id,
                                  first_response_due_at, resolution_due_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
                 now() + make_interval(mins => $20), now() + make_interval(mins => $21), $22)`,
        [id, scope.organizationId, workspaceId, number, body.subject, body.description ?? null, body.assigneeId ? 'open' : 'new',
          body.priority, body.channel, body.category ?? null, textList(body.tags), refs.companyId, body.contactId ?? null,
          body.requesterName ?? null, body.requesterEmail?.toLowerCase() ?? null, body.assigneeId ?? null, body.salesOrderId ?? null,
          body.itemId ?? null, targets.policyId, targets.firstResponseMinutes, targets.resolutionMinutes, actor.userId],
      );
      if (body.assigneeId) await this.event(tx, id, workspaceId, 'assignment', null, { to: body.assigneeId }, actor.userId);
      await svcAudit(tx, scope, 'svc_ticket', id, 'created', { priority: body.priority, channel: body.channel }, number);
      return this.load(tx, scope, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof ticketPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const current = await this.lock(tx, workspaceId, id);
      if (current.status === 'closed') throw new ConflictError('SVC_TICKET_CLOSED', 'Reopen the ticket before editing it');
      const refs = await this.checkRefs(tx, workspaceId, body);
      const sets: string[] = [];
      const p = new Params([id]);
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.subject !== undefined) set('subject', body.subject);
      if (body.description !== undefined) set('description', body.description);
      if (body.category !== undefined) set('category', body.category);
      if (body.tags !== undefined) set('tags', textList(body.tags));
      if (body.companyId !== undefined) set('company_id', refs.companyId);
      if (body.contactId !== undefined) set('contact_id', body.contactId);
      if (body.requesterName !== undefined) set('requester_name', body.requesterName);
      if (body.requesterEmail !== undefined) set('requester_email', body.requesterEmail?.toLowerCase() ?? null);
      if (body.salesOrderId !== undefined) set('sales_order_id', body.salesOrderId);
      if (body.itemId !== undefined) set('item_id', body.itemId);

      const priority = body.priority ?? current.priority;
      const companyId = body.companyId !== undefined ? refs.companyId : current.companyId;
      const retarget = (body.priority !== undefined && body.priority !== current.priority) || body.slaPolicyId !== undefined
        || (body.companyId !== undefined && refs.companyId !== current.companyId && !current.slaPolicyId);
      if (body.priority !== undefined) set('priority', body.priority);
      if (retarget) {
        const targets = await this.sla.targetsFor(tx, workspaceId, priority, companyId, body.slaPolicyId === undefined ? current.slaPolicyId : body.slaPolicyId);
        set('sla_policy_id', targets.policyId);
        sets.push(`first_response_due_at = created_at + make_interval(mins => ${p.add(targets.firstResponseMinutes)})`);
        sets.push(`resolution_due_at = created_at + make_interval(mins => ${p.add(targets.resolutionMinutes)} + paused_minutes)`);
      }
      if (body.assigneeId !== undefined && body.assigneeId !== current.assigneeId) {
        set('assignee_id', body.assigneeId);
        if (body.assigneeId && current.status === 'new') sets.push(`status = 'open'`);
      }
      if (sets.length === 0) return this.load(tx, scope, id);
      await tx.query(`UPDATE svc_tickets SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);

      if (body.priority !== undefined && body.priority !== current.priority) {
        await this.event(tx, id, workspaceId, 'priority', null, { from: current.priority, to: body.priority }, actor.userId);
      }
      if (body.assigneeId !== undefined && body.assigneeId !== current.assigneeId) {
        await this.event(tx, id, workspaceId, 'assignment', null, { from: current.assigneeId, to: body.assigneeId }, actor.userId);
      }
      if (retarget) await this.event(tx, id, workspaceId, 'sla', null, { reason: 'retargeted' }, actor.userId);
      await svcAudit(tx, scope, 'svc_ticket', id, 'updated', { fields: Object.keys(body) }, current.number);
      return this.load(tx, scope, id);
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const current = await this.lock(tx, workspaceId, id);
      await tx.query(`UPDATE svc_tickets SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await svcAudit(tx, scope, 'svc_ticket', id, 'deleted', {}, current.number);
      return { id };
    });
  }

  // ---- conversation and workflow

  /** A public reply counts as the first response; an internal note never does. */
  async reply(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof replyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const current = await this.lock(tx, workspaceId, id);
      if (current.status === 'closed') throw new ConflictError('SVC_TICKET_CLOSED', 'This ticket is closed. Reopen it to continue the conversation.');
      await this.event(tx, id, workspaceId, body.internal ? 'note' : 'reply', body.body, {}, actor.userId);
      if (!body.internal) {
        await tx.query(`UPDATE svc_tickets SET first_responded_at = coalesce(first_responded_at, now()), updated_at = now() WHERE id = $1`, [id]);
      }
      const next = body.status ?? (current.status === 'new' && !body.internal ? 'open' : null);
      if (next && next !== current.status) await this.moveTo(tx, scope, current, next, null);
      else await tx.query(`UPDATE svc_tickets SET updated_at = now() WHERE id = $1`, [id]);
      await svcAudit(tx, scope, 'svc_ticket', id, body.internal ? 'noted' : 'replied', {}, current.number);
      return this.load(tx, scope, id);
    });
  }

  async setStatus(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof statusBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const current = await this.lock(tx, workspaceId, id);
      if (current.status === body.status) return this.load(tx, scope, id);
      await this.moveTo(tx, scope, current, body.status, body.note ?? null);
      return this.load(tx, scope, id);
    });
  }

  private async moveTo(tx: SqlExecutor, scope: ServiceScope, current: TicketRow, next: TicketStatus, note: string | null) {
    if (current.status === 'closed' && next !== 'open') throw new ConflictError('SVC_TICKET_CLOSED', 'A closed ticket can only be reopened');
    if (next === 'new') throw new ValidationError({ status: 'A ticket cannot be moved back to New' });
    await tx.query(
      `UPDATE svc_tickets SET
              resolution_due_at = CASE WHEN paused_at IS NOT NULL AND $2 <> 'pending' THEN resolution_due_at + (now() - paused_at) ELSE resolution_due_at END,
              paused_minutes = paused_minutes + CASE WHEN paused_at IS NOT NULL AND $2 <> 'pending'
                                                     THEN ceil(extract(epoch FROM now() - paused_at) / 60)::int ELSE 0 END,
              paused_at = CASE WHEN $2 = 'pending' THEN coalesce(paused_at, now()) ELSE NULL END,
              resolved_at = CASE WHEN $2 IN ('resolved','closed') THEN coalesce(resolved_at, now()) ELSE NULL END,
              closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE NULL END,
              status = $2, updated_at = now()
        WHERE id = $1`,
      [current.id, next],
    );
    await this.event(tx, current.id, scope.workspaceId, 'status', note, { from: current.status, to: next }, scope.userId);
    await svcAudit(tx, scope, 'svc_ticket', current.id, 'status', { from: current.status, to: next }, current.number);
  }

  async rate(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof ratingBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      const current = await this.lock(tx, workspaceId, id);
      if (!['resolved', 'closed'].includes(current.status)) throw new ConflictError('SVC_TICKET_STATE', 'Only resolved tickets can be rated');
      await tx.query(`UPDATE svc_tickets SET satisfaction = $2, satisfaction_comment = $3, updated_at = now() WHERE id = $1`, [id, body.satisfaction, body.comment ?? null]);
      await tx.query(
        `UPDATE svc_csat_surveys SET status = 'responded', score = $2, comment = $3, responded_at = now()
          WHERE ticket_id = $1 AND status <> 'responded'`,
        [id, body.satisfaction, body.comment ?? null],
      );
      await this.event(tx, id, workspaceId, 'rating', body.comment ?? null, { satisfaction: body.satisfaction }, actor.userId);
      return this.load(tx, scope, id);
    });
  }

  async linkArticle(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof articleLinkBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      await this.lock(tx, workspaceId, id);
      const article = (await tx.query<{ title: string }>(
        `SELECT title FROM svc_kb_articles WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.articleId, workspaceId],
      ))[0];
      if (!article) throw new NotFoundError('Article', body.articleId);
      const inserted = await tx.query(
        `INSERT INTO svc_ticket_articles (ticket_id, article_id, linked_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING ticket_id`,
        [id, body.articleId, actor.userId],
      );
      if (inserted.length) await this.event(tx, id, workspaceId, 'link', null, { articleId: body.articleId, title: article.title }, actor.userId);
      return this.load(tx, scope, id);
    });
  }

  async unlinkArticle(actor: Actor, workspaceId: string, id: string, articleId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.tickets);
      await this.lock(tx, workspaceId, id);
      await tx.query(`DELETE FROM svc_ticket_articles WHERE ticket_id = $1 AND article_id = $2`, [id, articleId]);
      return this.load(tx, scope, id);
    });
  }

  // ---- lookups

  async customers(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['c.workspace_id = $1', 'c.deleted_at IS NULL', 'c.archived_at IS NULL'];
      if (query.q) where.push(`c.name ILIKE ${p.add(contains(query.q))}`);
      return tx.query(
        `SELECT c.id, c.name, c.email, c.lifecycle_status AS "lifecycleStatus",
                (SELECT count(*) FROM svc_tickets x WHERE x.company_id = c.id AND x.deleted_at IS NULL AND x.status IN ('new','open','pending'))::int AS "openTickets"
           FROM crm_companies c WHERE ${where.join(' AND ')}
          ORDER BY (c.lifecycle_status = 'customer') DESC, c.name LIMIT 50`,
        p.values,
      );
    });
  }

  async contacts(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['workspace_id = $1', 'deleted_at IS NULL', 'archived_at IS NULL'];
      if (query.companyId) where.push(`company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(first_name ILIKE ${t} OR last_name ILIKE ${t} OR email ILIKE ${t})`);
      }
      return tx.query(
        `SELECT id, trim(concat_ws(' ', first_name, last_name)) AS name, email, company_id AS "companyId"
           FROM crm_contacts WHERE ${where.join(' AND ')} ORDER BY first_name, last_name LIMIT 50`,
        p.values,
      );
    });
  }

  async members(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['m.workspace_id = $1', 'm.deleted_at IS NULL', 'u.deleted_at IS NULL'];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(u.first_name ILIKE ${t} OR u.last_name ILIKE ${t} OR u.email ILIKE ${t})`);
      }
      return tx.query(
        `SELECT u.id, ${USER_NAME_SQL('u')} AS name, u.email,
                (SELECT count(*) FROM svc_tickets x WHERE x.workspace_id = $1 AND x.assignee_id = u.id AND x.deleted_at IS NULL
                   AND x.status IN ('new','open','pending'))::int AS "openTickets"
           FROM core_members m JOIN core_users u ON u.id = m.user_id
          WHERE ${where.join(' AND ')} ORDER BY u.first_name, u.last_name LIMIT 100`,
        p.values,
      );
    });
  }

  async items(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['i.workspace_id = $1', 'i.deleted_at IS NULL'];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(i.sku ILIKE ${t} OR i.name ILIKE ${t})`);
      }
      return tx.query(`SELECT i.id, i.sku, i.name FROM scm_items i WHERE ${where.join(' AND ')} ORDER BY i.name LIMIT 50`, p.values);
    });
  }

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.tickets);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1', `o.status <> 'cancelled'`];
      if (query.companyId) where.push(`o.company_id = ${p.add(query.companyId)}`);
      if (query.q) where.push(`o.number ILIKE ${p.add(contains(query.q))}`);
      return tx.query(
        `SELECT o.id, o.number, o.status, o.order_date::text AS "orderDate", o.total::float AS total, o.currency
           FROM sls_orders o WHERE ${where.join(' AND ')} ORDER BY o.order_date DESC, o.created_at DESC LIMIT 30`,
        p.values,
      );
    });
  }

  // ---- dashboard

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.dashboard);
      const active = `t.status IN ('new','open','pending')`;
      const [kpis] = await tx.query<Record<string, number | null>>(
        `SELECT count(*) FILTER (WHERE ${active})::int AS active,
                count(*) FILTER (WHERE t.status = 'new')::int AS "new",
                count(*) FILTER (WHERE ${active} AND t.assignee_id IS NULL)::int AS unassigned,
                count(*) FILTER (WHERE t.status = 'pending')::int AS pending,
                count(*) FILTER (WHERE ${active} AND (${RESPONSE_SLA_SQL('t')} = 'breached' OR ${RESOLUTION_SLA_SQL('t')} = 'breached'))::int AS breached,
                count(*) FILTER (WHERE ${active} AND (${RESPONSE_SLA_SQL('t')} = 'at_risk' OR ${RESOLUTION_SLA_SQL('t')} = 'at_risk'))::int AS "atRisk",
                count(*) FILTER (WHERE t.created_at > now() - interval '30 days')::int AS "created30",
                count(*) FILTER (WHERE t.resolved_at > now() - interval '30 days')::int AS "resolved30",
                round((avg(extract(epoch FROM t.first_responded_at - t.created_at) / 3600)
                       FILTER (WHERE t.first_responded_at > now() - interval '30 days'))::numeric, 1)::float AS "avgFirstResponseHours",
                round((avg(extract(epoch FROM t.resolved_at - t.created_at) / 3600 - t.paused_minutes / 60.0)
                       FILTER (WHERE t.resolved_at > now() - interval '30 days'))::numeric, 1)::float AS "avgResolutionHours",
                round(100.0 * count(*) FILTER (WHERE t.resolved_at > now() - interval '30 days' AND ${RESOLUTION_SLA_SQL('t')} = 'met')
                      / nullif(count(*) FILTER (WHERE t.resolved_at > now() - interval '30 days' AND t.resolution_due_at IS NOT NULL), 0))::int AS "slaCompliance",
                round((avg(t.satisfaction) FILTER (WHERE t.resolved_at > now() - interval '90 days'))::numeric, 2)::float AS csat,
                count(t.satisfaction) FILTER (WHERE t.resolved_at > now() - interval '90 days')::int AS "csatResponses"
           FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL`,
        [workspaceId],
      );
      const trend = await tx.query(
        `SELECT d::date::text AS day,
                (SELECT count(*) FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.created_at::date = d::date)::int AS created,
                (SELECT count(*) FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.resolved_at::date = d::date)::int AS resolved
           FROM generate_series(current_date - 13, current_date, interval '1 day') d ORDER BY d`,
        [workspaceId],
      );
      const byPriority = await tx.query(
        `SELECT p AS priority, count(t.id)::int AS count
           FROM unnest(ARRAY['urgent','high','normal','low']) WITH ORDINALITY AS x(p, n)
           LEFT JOIN svc_tickets t ON t.priority = x.p AND t.workspace_id = $1 AND t.deleted_at IS NULL AND ${active}
          GROUP BY p, n ORDER BY n`,
        [workspaceId],
      );
      const byCategory = await tx.query(
        `SELECT coalesce(t.category, 'Uncategorised') AS category, count(*)::int AS count
           FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.created_at > now() - interval '30 days'
          GROUP BY 1 ORDER BY 2 DESC LIMIT 6`,
        [workspaceId],
      );
      const agents = await tx.query(
        `SELECT u.id, ${USER_NAME_SQL('u')} AS name,
                count(*) FILTER (WHERE ${active})::int AS open,
                count(*) FILTER (WHERE t.resolved_at > now() - interval '30 days')::int AS "resolved30",
                count(*) FILTER (WHERE ${active} AND (${RESPONSE_SLA_SQL('t')} = 'breached' OR ${RESOLUTION_SLA_SQL('t')} = 'breached'))::int AS breached,
                round((avg(t.satisfaction) FILTER (WHERE t.satisfaction IS NOT NULL))::numeric, 1)::float AS csat
           FROM svc_tickets t JOIN core_users u ON u.id = t.assignee_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
          GROUP BY u.id HAVING count(*) FILTER (WHERE ${active}) > 0 OR count(*) FILTER (WHERE t.resolved_at > now() - interval '30 days') > 0
          ORDER BY open DESC, "resolved30" DESC LIMIT 8`,
        [workspaceId],
      );
      const urgent = await tx.query(
        `SELECT t.id, t.number, t.subject, t.priority, t.status, c.name AS "customerName", ${USER_NAME_SQL('a')} AS "assigneeName",
                ${RESPONSE_SLA_SQL('t')} AS "responseSla", ${RESOLUTION_SLA_SQL('t')} AS "resolutionSla",
                t.first_response_due_at AS "firstResponseDueAt", t.resolution_due_at AS "resolutionDueAt"
           FROM svc_tickets t LEFT JOIN crm_companies c ON c.id = t.company_id LEFT JOIN core_users a ON a.id = t.assignee_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.status IN ('new','open')
          ORDER BY least(CASE WHEN t.first_responded_at IS NULL THEN t.first_response_due_at END, t.resolution_due_at) NULLS LAST, ${PRIORITY_RANK}
          LIMIT 8`,
        [workspaceId],
      );
      const topAccounts = await tx.query(
        `SELECT c.id, c.name, count(*)::int AS tickets, count(*) FILTER (WHERE ${active})::int AS open
           FROM svc_tickets t JOIN crm_companies c ON c.id = t.company_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.created_at > now() - interval '90 days'
          GROUP BY c.id ORDER BY 3 DESC LIMIT 5`,
        [workspaceId],
      );
      return { kpis, trend, byPriority, byCategory, agents, urgent, topAccounts };
    });
  }

  // ---- helpers

  private async checkRefs(
    tx: SqlExecutor,
    workspaceId: string,
    body: { companyId?: string | null; contactId?: string | null; assigneeId?: string | null; salesOrderId?: string | null; itemId?: string | null },
  ): Promise<{ companyId: string | null }> {
    let companyId = body.companyId ?? null;
    const one = async (sql: string, value: string, field: string, message: string) => {
      const rows = await tx.query<Record<string, string | null>>(sql, [value, workspaceId]);
      if (!rows[0]) throw new ValidationError({ [field]: message });
      return rows[0];
    };
    if (body.companyId) {
      await one(`SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, body.companyId, 'companyId', 'Unknown customer');
    }
    if (body.contactId) {
      const contact = await one(
        `SELECT company_id AS "companyId" FROM crm_contacts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        body.contactId, 'contactId', 'Unknown contact',
      );
      if (companyId && contact.companyId && contact.companyId !== companyId) throw new ValidationError({ contactId: 'This contact belongs to another customer' });
      if (body.companyId === undefined || body.companyId === null) companyId = contact.companyId ?? companyId;
    }
    if (body.assigneeId) {
      await one(
        `SELECT m.user_id FROM core_members m WHERE m.user_id = $1 AND m.workspace_id = $2 AND m.deleted_at IS NULL`,
        body.assigneeId, 'assigneeId', 'The assignee is not a member of this workspace',
      );
    }
    if (body.salesOrderId) {
      const order = await one(`SELECT company_id AS "companyId" FROM sls_orders WHERE id = $1 AND workspace_id = $2`, body.salesOrderId, 'salesOrderId', 'Unknown sales order');
      if (companyId && order.companyId !== companyId) throw new ValidationError({ salesOrderId: 'This order belongs to another customer' });
      companyId = companyId ?? order.companyId ?? null;
    }
    if (body.itemId) {
      await one(`SELECT id FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, body.itemId, 'itemId', 'Unknown product');
    }
    return { companyId };
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<TicketRow> {
    const rows = await tx.query<TicketRow>(
      `SELECT id, number, status, priority, company_id AS "companyId", assignee_id AS "assigneeId", sla_policy_id AS "slaPolicyId"
         FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Ticket', id);
    return rows[0];
  }

  private async event(tx: SqlExecutor, ticketId: string, workspaceId: string, kind: string, body: string | null, data: Record<string, unknown>, authorId: string | null) {
    await tx.query(
      `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ticketId, workspaceId, kind, body, json(data), authorId],
    );
  }
}
