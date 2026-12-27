import { createHash, randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CrmLandingPageRecord } from '../persistence/growth.records.js';
import { SvcAssistSessionRecord } from '../persistence/suite-channels.records.js';
import {
  CoreVaultItemRecord,
  CrmAbImpressionRecord,
  CrmAbTestRecord,
  CrmDomainRecord,
  CrmPageHeatRecord,
  CrmShortLinkRecord,
  CrmSitePageRecord,
  CrmSiteRecord,
  SvcVoiceSettingsRecord,
  WrkIntranetCommentRecord,
  WrkIntranetPostRecord,
  WrkNotebookRecord,
  WrkNoteRecord,
  WrkSheetCellRecord,
  WrkSheetRecord,
} from '../persistence/suite-platform.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { decryptJson, encryptJson } from './automation-crypto.js';

const slug = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const siteBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  published: z.boolean().default(false),
});
export const sitePageBody = z.object({
  title: z.string().trim().min(1).max(160),
  path: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  body: z.string().trim().min(1).max(20000),
});
export const heatBody = z.object({
  x: z.coerce.number().int().min(0).max(10000),
  y: z.coerce.number().int().min(0).max(10000),
  viewportW: z.coerce.number().int().min(1).max(10000),
  viewportH: z.coerce.number().int().min(1).max(10000),
});
export const abBody = z.object({
  name: z.string().trim().min(1).max(120),
  landingSlug: slug,
  variantAHeadline: z.string().trim().min(1).max(200),
  variantABody: z.string().trim().min(1).max(8000),
  variantBHeadline: z.string().trim().min(1).max(200),
  variantBBody: z.string().trim().min(1).max(8000),
});
export const linkBody = z.object({
  label: z.string().trim().min(1).max(120),
  targetUrl: z.string().trim().url().max(500),
  code: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
});
export const domainBody = z.object({
  hostname: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(253)
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/),
  targetPath: z.string().trim().min(1).max(200),
});
export const vaultBody = z.object({
  name: z.string().trim().min(1).max(120),
  username: z.string().trim().max(160).nullable().optional(),
  url: z.string().trim().max(300).nullable().optional(),
  secret: z.string().min(1).max(400),
});
export const postBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(8000),
});
export const commentBody = z.object({ body: z.string().trim().min(1).max(2000) });
export const notebookBody = z.object({ name: z.string().trim().min(1).max(120) });
export const noteBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(20000),
});
export const sheetBody = z.object({ name: z.string().trim().min(1).max(120) });
export const cellBody = z.object({
  rowIndex: z.coerce.number().int().min(0).max(199),
  colIndex: z.coerce.number().int().min(0).max(25),
  value: z.string().max(500),
});
export const voiceSettingsBody = z.object({
  callerId: z.string().trim().max(40).nullable().optional(),
  sipUri: z.string().trim().max(200).nullable().optional(),
  clickToCall: z.boolean().default(true),
});

type Actor = { userId: string };

function variantFor(visitorKey: string): 'a' | 'b' {
  const n = createHash('sha256').update(visitorKey).digest()[0] ?? 0;
  return n % 2 === 0 ? 'a' : 'b';
}

function randomCode(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

export class SuitePlatformService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly secretKey: string,
  ) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listSites(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const sites = await tx.em.find(CrmSiteRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const pages = sites.length
        ? await tx.em.find(CrmSitePageRecord, { where: sites.map((site) => ({ siteId: site.id })), order: { position: 'ASC' } })
        : [];
      return {
        items: sites.map((site) => ({
          ...site,
          publicPath: `/site/${workspaceId}/${site.slug}`,
          pages: pages.filter((page) => page.siteId === site.id),
        })),
      };
    });
  }

  async createSite(actor: Actor, workspaceId: string, body: z.infer<typeof siteBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(CrmSiteRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('SITE_SLUG', 'That site address is already used');
      const now = new Date();
      const row = tx.em.create(CrmSiteRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        published: body.published,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      const home = tx.em.create(CrmSitePageRecord, {
        id: randomUUID(),
        siteId: row.id,
        title: body.name,
        path: 'home',
        body: `Welcome to ${body.name}.`,
        position: 0,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(home);
      return { ...row, publicPath: `/site/${workspaceId}/${row.slug}`, pages: [home] };
    });
  }

  async publishSite(actor: Actor, workspaceId: string, siteId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmSiteRecord, { where: { id: siteId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Site', siteId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async addSitePage(actor: Actor, workspaceId: string, siteId: string, body: z.infer<typeof sitePageBody>) {
    return this.orm.run(async (tx) => {
      const site = await tx.em.findOne(CrmSiteRecord, { where: { id: siteId, workspaceId, deletedAt: IsNull() } });
      if (!site) throw new NotFoundError('Site', siteId);
      const clash = await tx.em.findOne(CrmSitePageRecord, { where: { siteId, path: body.path } });
      if (clash) throw new ConflictError('SITE_PAGE', 'That page path already exists');
      const count = await tx.em.count(CrmSitePageRecord, { where: { siteId } });
      const now = new Date();
      const row = tx.em.create(CrmSitePageRecord, {
        id: randomUUID(),
        siteId,
        title: body.title,
        path: body.path,
        body: body.body,
        position: count,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publicSite(workspaceId: string, slugValue: string, pagePath = 'home') {
    return this.orm.read(async (tx) => {
      const site = await tx.em.findOne(CrmSiteRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!site) throw new NotFoundError('Site');
      const pages = await tx.em.find(CrmSitePageRecord, { where: { siteId: site.id }, order: { position: 'ASC' } });
      const page = pages.find((item) => item.path === pagePath) ?? pages[0];
      if (!page) throw new NotFoundError('Site page');
      return { name: site.name, slug: site.slug, page, pages: pages.map((item) => ({ title: item.title, path: item.path })) };
    });
  }

  async recordHeat(workspaceId: string, slugValue: string, body: z.infer<typeof heatBody>) {
    return this.orm.run(async (tx) => {
      const page = await tx.em.findOne(CrmLandingPageRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Landing page');
      const row = tx.em.create(CrmPageHeatRecord, {
        id: randomUUID(),
        workspaceId,
        pageId: page.id,
        x: body.x,
        y: body.y,
        viewportW: body.viewportW,
        viewportH: body.viewportH,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { ok: true };
    });
  }

  async heatmap(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const pages = await tx.em.find(CrmLandingPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const page of pages) {
        const points = await tx.em.find(CrmPageHeatRecord, { where: { pageId: page.id }, order: { createdAt: 'DESC' }, take: 200 });
        items.push({ id: page.id, name: page.name, slug: page.slug, clicks: points.length, points: points.map((p) => ({ x: p.x, y: p.y })) });
      }
      return { items };
    });
  }

  async listTests(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const tests = await tx.em.find(CrmAbTestRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const test of tests) {
        const a = await tx.em.count(CrmAbImpressionRecord, { where: { testId: test.id, variant: 'a' } });
        const b = await tx.em.count(CrmAbImpressionRecord, { where: { testId: test.id, variant: 'b' } });
        items.push({ ...test, impressions: { a, b } });
      }
      return { items };
    });
  }

  async createTest(actor: Actor, workspaceId: string, body: z.infer<typeof abBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CrmAbTestRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        landingSlug: body.landingSlug,
        variantAHeadline: body.variantAHeadline,
        variantABody: body.variantABody,
        variantBHeadline: body.variantBHeadline,
        variantBBody: body.variantBBody,
        status: 'draft',
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setTestStatus(actor: Actor, workspaceId: string, testId: string, status: string) {
    if (!['draft', 'live', 'closed'].includes(status)) throw new ValidationError({ status: 'Unknown test status' });
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmAbTestRecord, { where: { id: testId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('A/B test', testId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async publicVariant(workspaceId: string, slugValue: string, visitorKey: string) {
    return this.orm.run(async (tx) => {
      const test = await tx.em.findOne(CrmAbTestRecord, {
        where: { workspaceId, landingSlug: slugValue, status: 'live', deletedAt: IsNull() },
      });
      if (!test) return null;
      const key = visitorKey.slice(0, 80) || 'anon';
      let impression = await tx.em.findOne(CrmAbImpressionRecord, { where: { testId: test.id, visitorKey: key } });
      if (!impression) {
        impression = tx.em.create(CrmAbImpressionRecord, {
          id: randomUUID(),
          testId: test.id,
          variant: variantFor(key),
          visitorKey: key,
          createdAt: new Date(),
        });
        await tx.em.save(impression);
      }
      const variant = impression.variant === 'b' ? 'b' : 'a';
      return {
        variant,
        headline: variant === 'b' ? test.variantBHeadline : test.variantAHeadline,
        body: variant === 'b' ? test.variantBBody : test.variantABody,
      };
    });
  }

  async listLinks(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(CrmShortLinkRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: items.map((item) => ({ ...item, publicPath: `/l/${item.code}` })) };
    });
  }

  async createLink(actor: Actor, workspaceId: string, body: z.infer<typeof linkBody>) {
    return this.orm.run(async (tx) => {
      const code = (body.code ?? randomCode()).toLowerCase();
      const existing = await tx.em.findOne(CrmShortLinkRecord, { where: { code, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('LINK_CODE', 'That short code is already used');
      const row = tx.em.create(CrmShortLinkRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        code,
        label: body.label,
        targetUrl: body.targetUrl,
        clicks: 0,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/l/${row.code}` };
    });
  }

  async resolveLink(code: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmShortLinkRecord, { where: { code: code.toLowerCase(), deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Short link');
      row.clicks += 1;
      await tx.em.save(row);
      return { targetUrl: row.targetUrl, label: row.label };
    });
  }

  async listDomains(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDomainRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createDomain(actor: Actor, workspaceId: string, body: z.infer<typeof domainBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(CrmDomainRecord, { where: { hostname: body.hostname, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('DOMAIN_TAKEN', 'That hostname is already connected');
      const now = new Date();
      const row = tx.em.create(CrmDomainRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        hostname: body.hostname,
        targetPath: body.targetPath,
        status: 'pending',
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async verifyDomain(actor: Actor, workspaceId: string, domainId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmDomainRecord, { where: { id: domainId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Domain', domainId);
      row.status = row.hostname.includes('.') ? 'verified' : 'failed';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listVault(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CoreVaultItemRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return {
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          username: row.username,
          url: row.url,
          createdAt: row.createdAt,
        })),
      };
    });
  }

  async createVault(actor: Actor, workspaceId: string, body: z.infer<typeof vaultBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CoreVaultItemRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        username: body.username ?? null,
        url: body.url ?? null,
        secretBlob: encryptJson(this.secretKey, { secret: body.secret }),
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, name: row.name, username: row.username, url: row.url };
    });
  }

  async revealVault(actor: Actor, workspaceId: string, itemId: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(CoreVaultItemRecord, { where: { id: itemId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Vault item', itemId);
      const secret = String(decryptJson(this.secretKey, row.secretBlob).secret ?? '');
      return { id: row.id, secret };
    });
  }

  async listIntranet(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const posts = await tx.em.find(WrkIntranetPostRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const comments = posts.length
        ? await tx.em.find(WrkIntranetCommentRecord, { where: posts.map((post) => ({ postId: post.id })), order: { createdAt: 'ASC' } })
        : [];
      return {
        items: posts.map((post) => ({
          ...post,
          comments: comments.filter((comment) => comment.postId === post.id),
        })),
      };
    });
  }

  async createPost(actor: Actor, workspaceId: string, body: z.infer<typeof postBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkIntranetPostRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        body: body.body,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, comments: [] };
    });
  }

  async addComment(actor: Actor, workspaceId: string, postId: string, body: z.infer<typeof commentBody>) {
    return this.orm.run(async (tx) => {
      const post = await tx.em.findOne(WrkIntranetPostRecord, { where: { id: postId, workspaceId, deletedAt: IsNull() } });
      if (!post) throw new NotFoundError('Post', postId);
      const row = tx.em.create(WrkIntranetCommentRecord, {
        id: randomUUID(),
        postId,
        body: body.body,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listNotebooks(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const notebooks = await tx.em.find(WrkNotebookRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const notes = notebooks.length
        ? await tx.em.find(WrkNoteRecord, { where: notebooks.map((book) => ({ notebookId: book.id })), order: { updatedAt: 'DESC' } })
        : [];
      return {
        items: notebooks.map((book) => ({
          ...book,
          notes: notes.filter((note) => note.notebookId === book.id),
        })),
      };
    });
  }

  async createNotebook(actor: Actor, workspaceId: string, body: z.infer<typeof notebookBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkNotebookRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, notes: [] };
    });
  }

  async addNote(actor: Actor, workspaceId: string, notebookId: string, body: z.infer<typeof noteBody>) {
    return this.orm.run(async (tx) => {
      const book = await tx.em.findOne(WrkNotebookRecord, { where: { id: notebookId, workspaceId, deletedAt: IsNull() } });
      if (!book) throw new NotFoundError('Notebook', notebookId);
      const now = new Date();
      const row = tx.em.create(WrkNoteRecord, {
        id: randomUUID(),
        notebookId,
        title: body.title,
        body: body.body,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listSheets(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkSheetRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createSheet(actor: Actor, workspaceId: string, body: z.infer<typeof sheetBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkSheetRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async sheetDetail(actor: Actor, workspaceId: string, sheetId: string) {
    return this.orm.read(async (tx) => {
      const sheet = await tx.em.findOne(WrkSheetRecord, { where: { id: sheetId, workspaceId, deletedAt: IsNull() } });
      if (!sheet) throw new NotFoundError('Sheet', sheetId);
      const cells = await tx.em.find(WrkSheetCellRecord, { where: { sheetId } });
      return { ...sheet, cells };
    });
  }

  async saveCell(actor: Actor, workspaceId: string, sheetId: string, body: z.infer<typeof cellBody>) {
    return this.orm.run(async (tx) => {
      const sheet = await tx.em.findOne(WrkSheetRecord, { where: { id: sheetId, workspaceId, deletedAt: IsNull() } });
      if (!sheet) throw new NotFoundError('Sheet', sheetId);
      let cell = await tx.em.findOne(WrkSheetCellRecord, { where: { sheetId, rowIndex: body.rowIndex, colIndex: body.colIndex } });
      if (!cell) {
        cell = tx.em.create(WrkSheetCellRecord, {
          id: randomUUID(),
          sheetId,
          rowIndex: body.rowIndex,
          colIndex: body.colIndex,
          value: body.value,
          updatedAt: new Date(),
        });
      } else {
        cell.value = body.value;
        cell.updatedAt = new Date();
      }
      await tx.em.save(cell);
      return cell;
    });
  }

  async voiceSettings(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(SvcVoiceSettingsRecord, { where: { workspaceId } });
      return row ?? { workspaceId, callerId: null, sipUri: null, clickToCall: true };
    });
  }

  async saveVoiceSettings(actor: Actor, workspaceId: string, body: z.infer<typeof voiceSettingsBody>) {
    return this.orm.run(async (tx) => {
      let row = await tx.em.findOne(SvcVoiceSettingsRecord, { where: { workspaceId } });
      if (!row) {
        row = tx.em.create(SvcVoiceSettingsRecord, {
          workspaceId,
          organizationId: await this.orgId(tx, workspaceId),
          callerId: body.callerId ?? null,
          sipUri: body.sipUri ?? null,
          clickToCall: body.clickToCall,
          updatedAt: new Date(),
        });
      } else {
        row.callerId = body.callerId ?? null;
        row.sipUri = body.sipUri ?? null;
        row.clickToCall = body.clickToCall;
        row.updatedAt = new Date();
      }
      await tx.em.save(row);
      return row;
    });
  }

  async markAssistSharing(code: string, sharing: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcAssistSessionRecord, { where: { code: code.toUpperCase(), deletedAt: IsNull() } });
      if (!row || row.status === 'ended') throw new NotFoundError('Assist session');
      row.sharing = sharing;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { code: row.code, sharing: row.sharing, status: row.status };
    });
  }
}
