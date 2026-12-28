import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmLandingPageRecord
} from '../persistence/growth.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { Actor } from '../types/actor.js';

const slug = z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/);

export const landingBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  headline: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  ctaLabel: z.string().trim().max(80).nullable().optional(),
  ctaHref: z.string().trim().max(400).nullable().optional(),
  published: z.boolean().optional(),
});

export class GrowthService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly frontendUrl: string,
  ) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listLandings(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmLandingPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return {
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          headline: row.headline,
          published: row.published,
          publicPath: `/p/${workspaceId}/${row.slug}`,
        })),
      };
    });
  }

  async createLanding(actor: Actor, workspaceId: string, body: z.infer<typeof landingBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CrmLandingPageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        headline: body.headline,
        body: body.body,
        ctaLabel: body.ctaLabel ?? null,
        ctaHref: body.ctaHref ?? null,
        published: body.published ?? false,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, slug: row.slug, published: row.published };
    });
  }

  async publishLanding(actor: Actor, workspaceId: string, pageId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmLandingPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Landing page', pageId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { id: row.id, published: row.published, publicPath: `/p/${workspaceId}/${row.slug}` };
    });
  }

  async publicLanding(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em
        .createQueryBuilder(CrmLandingPageRecord, 'p')
        .where('p.workspace_id = :workspaceId AND lower(p.slug) = :slug AND p.deleted_at IS NULL AND p.published = true', {
          workspaceId,
          slug: slugValue.toLowerCase(),
        })
        .getOne();
      if (!row) throw new NotFoundError('Landing page');
      return { headline: row.headline, body: row.body, ctaLabel: row.ctaLabel, ctaHref: row.ctaHref };
    });
  }

  frontendPath(path: string): string {
    return `${this.frontendUrl.replace(/\/$/, '')}${path}`;
  }
}
