import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { hashToken, randomToken } from '../../security/token-hash.js';
import { audit, contains, json, nextNumber, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type ServiceAccess, SVC_PREFIXES, SVC_SLUGS as S, svcAudit, USER_NAME_SQL } from '../common.js';
import type { SlaService } from './sla.service.js';

const slugParam = z.string().uuid();
const tokenParam = z.string().trim().regex(/^[a-f0-9]{64}$/);

export const portalSettingsBody = z.object({
  enabled: z.boolean().optional(),
  headline: z.string().trim().min(3).max(160).optional(),
  intro: z.string().trim().max(2000).nullable().optional(),
  allowTickets: z.boolean().optional(),
});

export const publicArticleQuery = z.object({
  q: z.string().trim().max(200).optional(),
  category: z.string().trim().max(80).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(50).optional(),
});

export const publicTicketBody = z.object({
  name: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(200),
  subject: z.string().trim().min(3).max(200),
  description: z.string().trim().min(3).max(20_000),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
});

export const publicReplyBody = z.object({ body: z.string().trim().min(1).max(20_000) });
export const publicRatingBody = z.object({
  satisfaction: z.coerce.number().int().min(1).max(5),
  comment: z.string().trim().max(2000).nullable().optional(),
});
export const publicFeedbackBody = z.object({ helpful: z.boolean() });

export { slugParam, tokenParam };

type PortalWorkspace = {
  workspaceId: string;
  organizationId: string;
  name: string;
  slug: string;
  timezone: string;
  enabled: boolean;
  headline: string;
  intro: string | null;
  allowTickets: boolean;
};

const TOKEN_DAYS = 30;

/** Staff settings and the unauthenticated customer help center / ticket tracker. */
export class PortalService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
    private readonly sla: SlaService,
  ) {}

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.portal);
      const settings = await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const workspace = await this.workspaceById(tx, workspaceId);
      return { ...settings, workspaceSlug: workspace.slug, workspaceName: workspace.name, publicPath: `/help/${workspaceId}` };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof portalSettingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.portal);
      this.access.require(scope, S.portal, AccessLevel.UPDATE, 'You cannot change the customer portal');
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const sets: string[] = [];
      const p = new Params([workspaceId]);
      if (body.enabled !== undefined) sets.push(`enabled = ${p.add(body.enabled)}`);
      if (body.headline !== undefined) sets.push(`headline = ${p.add(body.headline)}`);
      if (body.intro !== undefined) sets.push(`intro = ${p.add(body.intro)}`);
      if (body.allowTickets !== undefined) sets.push(`allow_tickets = ${p.add(body.allowTickets)}`);
      if (sets.length) {
        sets.push(`updated_by = ${p.add(actor.userId)}`, 'updated_at = now()');
        await tx.query(`UPDATE svc_portal_settings SET ${sets.join(', ')} WHERE workspace_id = $1`, p.values);
        await svcAudit(tx, scope, 'svc_kb_article', workspaceId, 'portal_updated', body);
      }
      const settings = await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const workspace = await this.workspaceById(tx, workspaceId);
      return { ...settings, workspaceSlug: workspace.slug, workspaceName: workspace.name, publicPath: `/help/${workspaceId}` };
    });
  }

  async publicHome(slug: string) {
    return this.sql.read(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const categories = await tx.query<{ category: string; count: number }>(
        `SELECT coalesce(k.category, 'General') AS category, count(*)::int AS count
           FROM svc_kb_articles k
          WHERE k.workspace_id = $1 AND k.deleted_at IS NULL AND k.status = 'published' AND k.visibility = 'public'
          GROUP BY 1 ORDER BY 1`,
        [portal.workspaceId],
      );
      const featured = await tx.query(
        `SELECT k.id, k.title, k.summary, k.category, k.views
           FROM svc_kb_articles k
          WHERE k.workspace_id = $1 AND k.deleted_at IS NULL AND k.status = 'published' AND k.visibility = 'public'
          ORDER BY k.views DESC, k.updated_at DESC LIMIT 6`,
        [portal.workspaceId],
      );
      return {
        workspace: { name: portal.name, slug: portal.slug },
        headline: portal.headline,
        intro: portal.intro,
        allowTickets: portal.allowTickets,
        categories,
        featured,
      };
    });
  }

  async publicArticles(slug: string, query: z.infer<typeof publicArticleQuery>) {
    return this.sql.read(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const page = pageFrom(query);
      const p = new Params([portal.workspaceId]);
      const where = [`k.workspace_id = $1`, `k.deleted_at IS NULL`, `k.status = 'published'`, `k.visibility = 'public'`];
      if (query.category) where.push(`lower(coalesce(k.category, 'General')) = lower(${p.add(query.category)})`);
      if (query.q) {
        const like = p.add(contains(query.q));
        where.push(`(k.title ILIKE ${like} OR k.summary ILIKE ${like} OR k.body ILIKE ${like})`);
      }
      const from = `svc_kb_articles k WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT k.id, k.title, k.summary, k.category, k.tags, k.views, k.updated_at AS "updatedAt"
           FROM ${from} ORDER BY k.updated_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(items, count?.total ?? 0, page);
    });
  }

  async publicArticle(slug: string, articleId: string) {
    return this.sql.run(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT k.id, k.title, k.summary, k.body, k.category, k.tags, k.views, k.helpful, k.not_helpful AS "notHelpful",
                k.updated_at AS "updatedAt"
           FROM svc_kb_articles k
          WHERE k.id = $1 AND k.workspace_id = $2 AND k.deleted_at IS NULL AND k.status = 'published' AND k.visibility = 'public'`,
        [articleId, portal.workspaceId],
      );
      const article = rows[0];
      if (!article) throw new NotFoundError('Article', articleId);
      await tx.query(`UPDATE svc_kb_articles SET views = views + 1 WHERE id = $1`, [articleId]);
      return { ...article, views: Number(article.views) + 1, workspace: { name: portal.name, slug: portal.slug } };
    });
  }

  async publicFeedback(slug: string, articleId: string, body: z.infer<typeof publicFeedbackBody>) {
    return this.sql.run(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const rows = await tx.query(
        `UPDATE svc_kb_articles SET helpful = helpful + $3::int, not_helpful = not_helpful + $4::int
          WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status = 'published' AND visibility = 'public'
          RETURNING helpful, not_helpful AS "notHelpful"`,
        [articleId, portal.workspaceId, body.helpful ? 1 : 0, body.helpful ? 0 : 1],
      );
      if (!rows[0]) throw new NotFoundError('Article', articleId);
      return rows[0];
    });
  }

  async publicCreateTicket(slug: string, body: z.infer<typeof publicTicketBody>) {
    return this.sql.run(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      if (!portal.allowTickets) throw new ConflictError('PORTAL_TICKETS_OFF', 'This help center is not taking new tickets');
      const email = body.email.toLowerCase();
      const contact = (
        await tx.query<{ id: string; companyId: string | null }>(
          `SELECT id, company_id AS "companyId" FROM crm_contacts
            WHERE workspace_id = $1 AND deleted_at IS NULL AND lower(email) = $2 LIMIT 1`,
          [portal.workspaceId, email],
        )
      )[0];
      const targets = await this.sla.targetsFor(tx, portal.workspaceId, body.priority, contact?.companyId ?? null, null);
      const id = randomUUID();
      const number = await nextNumber(tx, portal.organizationId, 'svc_ticket', SVC_PREFIXES);
      await tx.query(
        `INSERT INTO svc_tickets (id, organization_id, workspace_id, number, subject, description, status, priority, channel,
                                  company_id, contact_id, requester_name, requester_email, sla_policy_id,
                                  first_response_due_at, resolution_due_at)
         VALUES ($1,$2,$3,$4,$5,$6,'new',$7,'portal',$8,$9,$10,$11,$12,
                 now() + make_interval(mins => $13), now() + make_interval(mins => $14))`,
        [
          id, portal.organizationId, portal.workspaceId, number, body.subject, body.description, body.priority,
          contact?.companyId ?? null, contact?.id ?? null, body.name, email, targets.policyId,
          targets.firstResponseMinutes, targets.resolutionMinutes,
        ],
      );
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
        [randomUUID(), id, portal.workspaceId, body.description, json({ source: 'portal' })],
      );
      const token = randomToken();
      await tx.query(
        `INSERT INTO svc_portal_tokens (id, workspace_id, ticket_id, token_hash, email, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6))`,
        [randomUUID(), portal.workspaceId, id, hashToken(token), email, TOKEN_DAYS],
      );
      await audit(tx, {
        organizationId: portal.organizationId,
        workspaceId: portal.workspaceId,
        actor: { type: 'system', id: null },
        entity: 'svc_ticket',
        entityId: id,
        entityRef: number,
        action: 'portal_created',
        data: { email },
      });
      return { token, number, ticketId: id };
    });
  }

  async publicTicket(slug: string, token: string) {
    return this.sql.read(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const ticketId = await this.ticketIdForToken(tx, portal.workspaceId, token);
      return this.publicTicketView(tx, portal, ticketId);
    });
  }

  async publicReply(slug: string, token: string, body: z.infer<typeof publicReplyBody>) {
    return this.sql.run(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const ticketId = await this.ticketIdForToken(tx, portal.workspaceId, token);
      const rows = await tx.query<{ status: string }>(
        `SELECT status FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [ticketId, portal.workspaceId],
      );
      const current = rows[0];
      if (!current) throw new NotFoundError('Ticket', ticketId);
      if (current.status === 'closed') throw new ConflictError('SVC_TICKET_CLOSED', 'This ticket is closed');
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
        [randomUUID(), ticketId, portal.workspaceId, body.body, json({ source: 'portal' })],
      );
      if (current.status === 'pending' || current.status === 'resolved') {
        await tx.query(`UPDATE svc_tickets SET status = 'open', resolved_at = NULL, paused_at = NULL, updated_at = now() WHERE id = $1`, [ticketId]);
        await tx.query(
          `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
           VALUES ($1,$2,$3,'status',$4,$5,NULL)`,
          [randomUUID(), ticketId, portal.workspaceId, 'Customer replied', json({ from: current.status, to: 'open' })],
        );
      } else {
        await tx.query(`UPDATE svc_tickets SET updated_at = now() WHERE id = $1`, [ticketId]);
      }
      return this.publicTicketView(tx, portal, ticketId);
    });
  }

  async publicRate(slug: string, token: string, body: z.infer<typeof publicRatingBody>) {
    return this.sql.run(async (tx) => {
      const portal = await this.requirePublic(tx, slug);
      const ticketId = await this.ticketIdForToken(tx, portal.workspaceId, token);
      const rows = await tx.query<{ status: string; satisfaction: number | null }>(
        `SELECT status, satisfaction FROM svc_tickets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [ticketId, portal.workspaceId],
      );
      const current = rows[0];
      if (!current) throw new NotFoundError('Ticket', ticketId);
      if (!['resolved', 'closed'].includes(current.status)) {
        throw new ConflictError('SVC_TICKET_OPEN', 'Rate the ticket after it is resolved');
      }
      if (current.satisfaction !== null) throw new ConflictError('SVC_TICKET_RATED', 'This ticket already has a rating');
      await tx.query(
        `UPDATE svc_tickets SET satisfaction = $2, satisfaction_comment = $3, updated_at = now() WHERE id = $1`,
        [ticketId, body.satisfaction, body.comment ?? null],
      );
      await tx.query(
        `UPDATE svc_csat_surveys SET status = 'responded', score = $2, comment = $3, responded_at = now()
          WHERE ticket_id = $1 AND status <> 'responded'`,
        [ticketId, body.satisfaction, body.comment ?? null],
      );
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'rating',$4,$5,NULL)`,
        [randomUUID(), ticketId, portal.workspaceId, body.comment ?? null, json({ satisfaction: body.satisfaction })],
      );
      return this.publicTicketView(tx, portal, ticketId);
    });
  }

  private async publicTicketView(tx: SqlExecutor, portal: PortalWorkspace, ticketId: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT t.id, t.number, t.subject, t.description, t.status, t.priority, t.created_at AS "createdAt",
              t.updated_at AS "updatedAt", t.resolved_at AS "resolvedAt", t.satisfaction, t.satisfaction_comment AS "satisfactionComment",
              ${USER_NAME_SQL('a')} AS "assigneeName"
         FROM svc_tickets t LEFT JOIN core_users a ON a.id = t.assignee_id
        WHERE t.id = $1 AND t.workspace_id = $2 AND t.deleted_at IS NULL`,
      [ticketId, portal.workspaceId],
    );
    const ticket = rows[0];
    if (!ticket) throw new NotFoundError('Ticket', ticketId);
    const events = await tx.query(
      `SELECT e.id, e.kind, e.body, e.created_at AS "createdAt",
              CASE WHEN e.author_id IS NULL THEN 'You' ELSE coalesce(${USER_NAME_SQL('u')}, 'Support') END AS "authorName"
         FROM svc_ticket_events e LEFT JOIN core_users u ON u.id = e.author_id
        WHERE e.ticket_id = $1 AND e.kind IN ('reply','status','rating')
        ORDER BY e.created_at, e.id`,
      [ticketId],
    );
    return { ...ticket, events, workspace: { name: portal.name, slug: portal.slug } };
  }

  private async ticketIdForToken(tx: SqlExecutor, workspaceId: string, token: string) {
    const rows = await tx.query<{ ticketId: string }>(
      `SELECT ticket_id AS "ticketId" FROM svc_portal_tokens
        WHERE workspace_id = $1 AND token_hash = $2 AND expires_at > now()`,
      [workspaceId, hashToken(token)],
    );
    if (!rows[0]) throw new NotFoundError('Ticket');
    return rows[0].ticketId;
  }

  private async requirePublic(tx: SqlExecutor, slug: string): Promise<PortalWorkspace> {
    const workspace = await this.workspaceByPublicId(tx, slug);
    await this.assertServiceEnabled(tx, workspace.workspaceId);
    const rows = await tx.query<{ enabled: boolean; headline: string; intro: string | null; allowTickets: boolean }>(
      `SELECT enabled, headline, intro, allow_tickets AS "allowTickets" FROM svc_portal_settings WHERE workspace_id = $1`,
      [workspace.workspaceId],
    );
    const settings = rows[0];
    if (!settings?.enabled) throw new NotFoundError('Help center');
    return { ...workspace, ...settings };
  }

  private async workspaceByPublicId(tx: SqlExecutor, workspaceId: string) {
    const rows = await tx.query<{ workspaceId: string; organizationId: string; name: string; slug: string; timezone: string }>(
      `SELECT id AS "workspaceId", organization_id AS "organizationId", name, slug, timezone
         FROM core_workspaces WHERE id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    const row = rows[0];
    if (!row?.organizationId) throw new NotFoundError('Help center');
    return row;
  }

  private async workspaceById(tx: SqlExecutor, workspaceId: string) {
    const rows = await tx.query<{ slug: string; name: string }>(
      `SELECT slug, name FROM core_workspaces WHERE id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Workspace', workspaceId);
    return rows[0];
  }

  private async assertServiceEnabled(tx: SqlExecutor, workspaceId: string) {
    const { requireProductOrOpen } = await import('../../platform/module-access.js');
    await requireProductOrOpen(tx, workspaceId, 'svc', 'Help center');
  }

  private async ensureSettings(tx: SqlExecutor, organizationId: string, workspaceId: string) {
    await tx.query(
      `INSERT INTO svc_portal_settings (workspace_id, organization_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [workspaceId, organizationId],
    );
    const rows = await tx.query<{ enabled: boolean; headline: string; intro: string | null; allowTickets: boolean }>(
      `SELECT enabled, headline, intro, allow_tickets AS "allowTickets" FROM svc_portal_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    const row = rows[0];
    if (!row) throw new ValidationError({ portal: 'Portal settings are missing' });
    return row;
  }
}
