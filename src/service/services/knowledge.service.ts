import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { contains, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type ServiceAccess, type ServiceScope, SVC_SLUGS as S, svcAudit, textList, USER_NAME_SQL } from '../common.js';

export const articleBody = z.object({
  title: z.string().trim().min(3).max(200),
  summary: z.string().trim().max(500).nullable().optional(),
  body: z.string().max(100_000).default(''),
  category: z.string().trim().max(80).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  visibility: z.enum(['internal', 'public']).default('internal'),
  status: z.enum(['draft', 'published', 'archived']).default('draft'),
});
export const articlePatch = articleBody.partial();
export const articleListQuery = z.object({
  status: z.enum(['draft', 'published', 'archived', 'all']).optional(),
  visibility: z.enum(['internal', 'public']).optional(),
  category: z.string().trim().max(80).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const feedbackBody = z.object({ helpful: z.boolean() });

/** Knowledge base: internal runbooks and public help articles that agents link from tickets. */
export class KnowledgeService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
  ) {}

  /** Readers without write access only see published articles. */
  async articles(actor: Actor, workspaceId: string, query: z.infer<typeof articleListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      const editor = this.access.can(scope, S.knowledge, AccessLevel.WRITE);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['k.workspace_id = $1', 'k.deleted_at IS NULL'];
      const status = editor ? (query.status ?? 'all') : 'published';
      if (status !== 'all') where.push(`k.status = ${p.add(status)}`);
      if (query.visibility) where.push(`k.visibility = ${p.add(query.visibility)}`);
      if (query.category) where.push(`lower(k.category) = lower(${p.add(query.category)})`);
      let rank = '0::float';
      if (query.q) {
        const ts = p.add(query.q);
        const like = p.add(contains(query.q));
        where.push(`(to_tsvector('simple', k.title || ' ' || coalesce(k.summary, '') || ' ' || k.body) @@ plainto_tsquery('simple', ${ts})
                     OR k.title ILIKE ${like} OR ${p.add(query.q.toLowerCase())} = ANY(k.tags))`);
        rank = `ts_rank(to_tsvector('simple', k.title || ' ' || coalesce(k.summary, '') || ' ' || k.body), plainto_tsquery('simple', ${ts}))
                + CASE WHEN k.title ILIKE ${like} THEN 1 ELSE 0 END`;
      }
      const from = `svc_kb_articles k LEFT JOIN core_users u ON u.id = k.author_id WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT k.id, k.title, k.summary, k.category, k.tags, k.visibility, k.status, k.views, k.helpful, k.not_helpful AS "notHelpful",
                (SELECT count(*) FROM svc_ticket_articles l WHERE l.article_id = k.id)::int AS "linkedTickets",
                ${USER_NAME_SQL('u')} AS "authorName", k.published_at AS "publishedAt", k.updated_at AS "updatedAt"
           FROM ${from}
          ORDER BY ${rank} DESC, (k.status = 'published') DESC, k.updated_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const categories = await tx.query<{ category: string; count: number }>(
        `SELECT k.category, count(*)::int AS count FROM svc_kb_articles k
          WHERE k.workspace_id = $1 AND k.deleted_at IS NULL AND k.category IS NOT NULL ${editor ? '' : `AND k.status = 'published'`}
          GROUP BY k.category ORDER BY k.category`,
        [workspaceId],
      );
      return { categories, canEdit: editor, ...paged(items, count?.total ?? 0, page) };
    });
  }

  /** Opening an article counts a view. */
  async article(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      const article = await this.load(tx, scope, id);
      await tx.query(`UPDATE svc_kb_articles SET views = views + 1 WHERE id = $1`, [id]);
      return { ...article, views: article.views + 1 };
    });
  }

  private async load(tx: SqlExecutor, scope: ServiceScope, id: string) {
    const editor = this.access.can(scope, S.knowledge, AccessLevel.WRITE);
    const rows = await tx.query<Record<string, unknown> & { status: string; views: number }>(
      `SELECT k.id, k.title, k.summary, k.body, k.category, k.tags, k.visibility, k.status, k.views, k.helpful, k.not_helpful AS "notHelpful",
              k.author_id AS "authorId", ${USER_NAME_SQL('u')} AS "authorName", k.published_at AS "publishedAt",
              k.created_at AS "createdAt", k.updated_at AS "updatedAt"
         FROM svc_kb_articles k LEFT JOIN core_users u ON u.id = k.author_id
        WHERE k.id = $1 AND k.workspace_id = $2 AND k.deleted_at IS NULL`,
      [id, scope.workspaceId],
    );
    const article = rows[0];
    if (!article || (!editor && article.status !== 'published')) throw new NotFoundError('Article', id);
    const tickets = await tx.query(
      `SELECT t.id, t.number, t.subject, t.status FROM svc_ticket_articles l JOIN svc_tickets t ON t.id = l.ticket_id
        WHERE l.article_id = $1 AND t.deleted_at IS NULL ORDER BY l.created_at DESC LIMIT 10`,
      [id],
    );
    return { ...article, tickets, canEdit: editor };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof articleBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO svc_kb_articles (id, organization_id, workspace_id, title, summary, body, category, tags, visibility, status, author_id, published_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, CASE WHEN $10 = 'published' THEN now() END)`,
        [id, scope.organizationId, workspaceId, body.title, body.summary ?? null, body.body, body.category ?? null, textList(body.tags),
          body.visibility, body.status, actor.userId],
      );
      await svcAudit(tx, scope, 'svc_kb_article', id, 'created', { status: body.status });
      return this.load(tx, scope, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof articlePatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      await this.exists(tx, workspaceId, id);
      const sets: string[] = [];
      const p = new Params([id]);
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.title !== undefined) set('title', body.title);
      if (body.summary !== undefined) set('summary', body.summary);
      if (body.body !== undefined) set('body', body.body);
      if (body.category !== undefined) set('category', body.category);
      if (body.tags !== undefined) set('tags', textList(body.tags));
      if (body.visibility !== undefined) set('visibility', body.visibility);
      if (body.status !== undefined) {
        const status = p.add(body.status);
        sets.push(`status = ${status}`, `published_at = CASE WHEN ${status} = 'published' THEN coalesce(published_at, now()) ELSE published_at END`);
      }
      if (sets.length) {
        await tx.query(`UPDATE svc_kb_articles SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
        await svcAudit(tx, scope, 'svc_kb_article', id, 'updated', { fields: Object.keys(body) });
      }
      return this.load(tx, scope, id);
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      await this.exists(tx, workspaceId, id);
      await tx.query(`UPDATE svc_kb_articles SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await svcAudit(tx, scope, 'svc_kb_article', id, 'deleted');
      return { id };
    });
  }

  async feedback(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof feedbackBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.knowledge);
      await this.exists(tx, workspaceId, id);
      await tx.query(
        `UPDATE svc_kb_articles SET helpful = helpful + $2::int, not_helpful = not_helpful + $3::int WHERE id = $1`,
        [id, body.helpful ? 1 : 0, body.helpful ? 0 : 1],
      );
      return this.load(tx, scope, id);
    });
  }

  private async exists(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query(`SELECT 1 FROM svc_kb_articles WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, workspaceId]);
    if (!rows.length) throw new NotFoundError('Article', id);
  }
}
