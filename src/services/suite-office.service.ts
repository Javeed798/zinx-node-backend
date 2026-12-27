import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCardRecord,
  PeoVisitorRecord,
  WrkBugRecord,
  WrkGuideRecord,
  WrkGuideStepRecord,
  WrkOfficeItemRecord,
  WrkSharedInboxRecord,
  WrkSharedMessageRecord,
  WrkTodoItemRecord,
  WrkTodoListRecord,
  WrkWikiPageRecord,
  WrkWikiSpaceRecord,
  WrkWriterDocRecord,
} from '../persistence/suite-office.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

const slug = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const writerBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().max(50_000).default(''),
  slug: slug.optional(),
});
export const officeItemBody = z.object({
  kind: z.enum(['sales_document', 'collateral']),
  title: z.string().trim().min(1).max(160),
  slug: slug.optional(),
  body: z.string().max(50_000).default(''),
  audience: z.string().trim().max(160).nullable().optional(),
  published: z.boolean().default(false),
});
export const writerPatch = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  body: z.string().max(50_000).optional(),
});
export const wikiSpaceBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
});
export const wikiPageBody = z.object({
  title: z.string().trim().min(1).max(160),
  slug,
  body: z.string().max(50_000).default(''),
  published: z.boolean().default(false),
});
export const inboxBody = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().email().max(160),
});
export const sharedMessageBody = z.object({
  fromName: z.string().trim().min(1).max(120),
  fromEmail: z.string().trim().email().max(160),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8000),
});
export const todoListBody = z.object({
  name: z.string().trim().min(1).max(120),
});
export const todoItemBody = z.object({
  title: z.string().trim().min(1).max(200),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
export const cardBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  title: z.string().trim().min(1).max(120),
  company: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().email().max(160).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  published: z.boolean().default(false),
});
export const visitorBody = z.object({
  name: z.string().trim().min(1).max(120),
  company: z.string().trim().max(120).nullable().optional(),
  hostName: z.string().trim().min(1).max(120),
  purpose: z.string().trim().max(240).nullable().optional(),
});
export const guideBody = z.object({
  name: z.string().trim().min(1).max(120),
  body: z.string().max(4000).default(''),
});
export const guideStepBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(4000),
});
export const bugBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(8000),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
});
export const bugStatusBody = z.object({
  status: z.enum(['open', 'in_progress', 'resolved', 'closed']),
});

function slugify(value: string): string {
  const next = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return next || 'document';
}

function writerView(row: WrkWriterDocRecord, workspaceId: string) {
  return {
    ...row,
    publicPath: row.slug ? `/write/${workspaceId}/${row.slug}` : null,
  };
}

function officeView(row: WrkOfficeItemRecord, workspaceId: string) {
  return {
    ...row,
    publicPath: `/office/${workspaceId}/${row.slug}`,
  };
}

export class SuiteOfficeService {
  constructor(private readonly orm: OrmUnitOfWork) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listWriter(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(WrkWriterDocRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items: rows.map((row) => writerView(row, workspaceId)) };
    });
  }

  async createWriter(actor: Actor, workspaceId: string, body: z.infer<typeof writerBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueWriterSlug(tx, workspaceId, body.slug ?? slugify(body.title), Boolean(body.slug));
      const row = tx.em.create(WrkWriterDocRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        body: body.body,
        slug: nextSlug,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return writerView(row, workspaceId);
    });
  }

  async updateWriter(actor: Actor, workspaceId: string, docId: string, body: z.infer<typeof writerPatch>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkWriterDocRecord, { where: { id: docId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Document', docId);
      if (body.title !== undefined) row.title = body.title;
      if (body.body !== undefined) row.body = body.body;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return writerView(row, workspaceId);
    });
  }

  async publishWriter(actor: Actor, workspaceId: string, docId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkWriterDocRecord, { where: { id: docId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Document', docId);
      if (!row.slug) row.slug = slugify(row.title);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return writerView(row, workspaceId);
    });
  }

  async publicWriter(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkWriterDocRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Document');
      return { title: row.title, body: row.body };
    });
  }

  async listOffice(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(WrkOfficeItemRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items: rows.map((row) => officeView(row, workspaceId)) };
    });
  }

  async createOffice(actor: Actor, workspaceId: string, body: z.infer<typeof officeItemBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueOfficeSlug(tx, workspaceId, body.slug ?? slugify(body.title), Boolean(body.slug));
      const row = tx.em.create(WrkOfficeItemRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        kind: body.kind,
        title: body.title,
        slug: nextSlug,
        body: body.body,
        audience: body.audience ?? null,
        published: body.published,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return officeView(row, workspaceId);
    });
  }

  async publishOffice(actor: Actor, workspaceId: string, itemId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkOfficeItemRecord, { where: { id: itemId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Office item', itemId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return officeView(row, workspaceId);
    });
  }

  async publicOffice(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkOfficeItemRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Office item');
      return { kind: row.kind, title: row.title, body: row.body, audience: row.audience };
    });
  }

  async listWiki(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const spaces = await tx.em.find(WrkWikiSpaceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const space of spaces) {
        const pages = await tx.em.find(WrkWikiPageRecord, { where: { spaceId: space.id, deletedAt: IsNull() }, order: { createdAt: 'ASC' } });
        items.push({
          ...space,
          pages: pages.map((page) => ({
            ...page,
            publicPath: `/wiki/${workspaceId}/${space.slug}/${page.slug}`,
          })),
        });
      }
      return { items };
    });
  }

  async createWikiSpace(actor: Actor, workspaceId: string, body: z.infer<typeof wikiSpaceBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(WrkWikiSpaceRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('WIKI_SLUG', 'That wiki space slug is already used');
      const row = tx.em.create(WrkWikiSpaceRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, pages: [] };
    });
  }

  async createWikiPage(actor: Actor, workspaceId: string, spaceId: string, body: z.infer<typeof wikiPageBody>) {
    return this.orm.run(async (tx) => {
      const space = await tx.em.findOne(WrkWikiSpaceRecord, { where: { id: spaceId, workspaceId, deletedAt: IsNull() } });
      if (!space) throw new NotFoundError('Wiki space', spaceId);
      const existing = await tx.em.findOne(WrkWikiPageRecord, { where: { spaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('WIKI_PAGE_SLUG', 'That wiki page slug is already used');
      const row = tx.em.create(WrkWikiPageRecord, {
        id: randomUUID(),
        spaceId,
        title: body.title,
        slug: body.slug,
        body: body.body,
        published: body.published,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/wiki/${workspaceId}/${space.slug}/${row.slug}` };
    });
  }

  async publishWikiPage(actor: Actor, workspaceId: string, pageId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const page = await tx.em.findOne(WrkWikiPageRecord, { where: { id: pageId, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Wiki page', pageId);
      const space = await tx.em.findOne(WrkWikiSpaceRecord, { where: { id: page.spaceId, workspaceId, deletedAt: IsNull() } });
      if (!space) throw new NotFoundError('Wiki space');
      page.published = published;
      page.updatedAt = new Date();
      await tx.em.save(page);
      return { ...page, publicPath: `/wiki/${workspaceId}/${space.slug}/${page.slug}` };
    });
  }

  async publicWiki(workspaceId: string, spaceSlug: string, pageSlug: string) {
    return this.orm.read(async (tx) => {
      const space = await tx.em.findOne(WrkWikiSpaceRecord, { where: { workspaceId, slug: spaceSlug, deletedAt: IsNull() } });
      if (!space) throw new NotFoundError('Wiki space');
      const page = await tx.em.findOne(WrkWikiPageRecord, { where: { spaceId: space.id, slug: pageSlug, published: true, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Wiki page');
      return { space: space.name, title: page.title, body: page.body };
    });
  }

  async listInboxes(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const inboxes = await tx.em.find(WrkSharedInboxRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const inbox of inboxes) {
        const messages = await tx.em.find(WrkSharedMessageRecord, { where: { inboxId: inbox.id }, order: { createdAt: 'DESC' } });
        items.push({ ...inbox, messages });
      }
      return { items };
    });
  }

  async createInbox(actor: Actor, workspaceId: string, body: z.infer<typeof inboxBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkSharedInboxRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        address: body.address.toLowerCase(),
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, messages: [] };
    });
  }

  async addInboxMessage(actor: Actor, workspaceId: string, inboxId: string, body: z.infer<typeof sharedMessageBody>) {
    return this.orm.run(async (tx) => {
      const inbox = await tx.em.findOne(WrkSharedInboxRecord, { where: { id: inboxId, workspaceId, deletedAt: IsNull() } });
      if (!inbox) throw new NotFoundError('Shared inbox', inboxId);
      const row = tx.em.create(WrkSharedMessageRecord, {
        id: randomUUID(),
        inboxId,
        fromName: body.fromName,
        fromEmail: body.fromEmail.toLowerCase(),
        subject: body.subject,
        body: body.body,
        status: 'open',
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setInboxMessageStatus(actor: Actor, workspaceId: string, messageId: string, status: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkSharedMessageRecord, { where: { id: messageId } });
      if (!row) throw new NotFoundError('Message', messageId);
      const inbox = await tx.em.findOne(WrkSharedInboxRecord, { where: { id: row.inboxId, workspaceId, deletedAt: IsNull() } });
      if (!inbox) throw new NotFoundError('Shared inbox');
      if (!['open', 'assigned', 'closed'].includes(status)) throw new ConflictError('MESSAGE_STATUS', 'That status is not valid');
      row.status = status;
      await tx.em.save(row);
      return row;
    });
  }

  async listTodos(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const lists = await tx.em.find(WrkTodoListRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const list of lists) {
        const rows = await tx.em.find(WrkTodoItemRecord, { where: { listId: list.id }, order: { createdAt: 'ASC' } });
        items.push({ ...list, items: rows });
      }
      return { items };
    });
  }

  async createTodoList(actor: Actor, workspaceId: string, body: z.infer<typeof todoListBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkTodoListRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, items: [] };
    });
  }

  async addTodoItem(actor: Actor, workspaceId: string, listId: string, body: z.infer<typeof todoItemBody>) {
    return this.orm.run(async (tx) => {
      const list = await tx.em.findOne(WrkTodoListRecord, { where: { id: listId, workspaceId, deletedAt: IsNull() } });
      if (!list) throw new NotFoundError('To-do list', listId);
      const row = tx.em.create(WrkTodoItemRecord, {
        id: randomUUID(),
        listId,
        title: body.title,
        done: false,
        dueOn: body.dueOn ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async toggleTodoItem(actor: Actor, workspaceId: string, itemId: string, done: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkTodoItemRecord, { where: { id: itemId } });
      if (!row) throw new NotFoundError('To-do item', itemId);
      const list = await tx.em.findOne(WrkTodoListRecord, { where: { id: row.listId, workspaceId, deletedAt: IsNull() } });
      if (!list) throw new NotFoundError('To-do list');
      row.done = done;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listCards(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmCardRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: rows.map((row) => ({ ...row, publicPath: `/card/${workspaceId}/${row.slug}` })) };
    });
  }

  async createCard(actor: Actor, workspaceId: string, body: z.infer<typeof cardBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(CrmCardRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('CARD_SLUG', 'That card slug is already used');
      const row = tx.em.create(CrmCardRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        title: body.title,
        company: body.company ?? null,
        email: body.email ?? null,
        phone: body.phone ?? null,
        published: body.published,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/card/${workspaceId}/${row.slug}` };
    });
  }

  async publishCard(actor: Actor, workspaceId: string, cardId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmCardRecord, { where: { id: cardId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Business card', cardId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/card/${workspaceId}/${row.slug}` };
    });
  }

  async publicCard(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(CrmCardRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Business card');
      return { name: row.name, title: row.title, company: row.company, email: row.email, phone: row.phone };
    });
  }

  async listVisitors(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(PeoVisitorRecord, { where: { workspaceId }, order: { checkedInAt: 'DESC' } });
      return { items };
    });
  }

  async checkInVisitor(actor: Actor, workspaceId: string, body: z.infer<typeof visitorBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoVisitorRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        company: body.company ?? null,
        hostName: body.hostName,
        purpose: body.purpose ?? null,
        checkedInAt: new Date(),
        checkedOutAt: null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async checkOutVisitor(actor: Actor, workspaceId: string, visitorId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PeoVisitorRecord, { where: { id: visitorId, workspaceId } });
      if (!row) throw new NotFoundError('Visitor', visitorId);
      if (!row.checkedOutAt) {
        row.checkedOutAt = new Date();
        await tx.em.save(row);
      }
      return row;
    });
  }

  async listGuides(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const guides = await tx.em.find(WrkGuideRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const guide of guides) {
        const steps = await tx.em.find(WrkGuideStepRecord, { where: { guideId: guide.id }, order: { position: 'ASC' } });
        items.push({ ...guide, steps });
      }
      return { items };
    });
  }

  async createGuide(actor: Actor, workspaceId: string, body: z.infer<typeof guideBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkGuideRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        body: body.body,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, steps: [] };
    });
  }

  async addGuideStep(actor: Actor, workspaceId: string, guideId: string, body: z.infer<typeof guideStepBody>) {
    return this.orm.run(async (tx) => {
      const guide = await tx.em.findOne(WrkGuideRecord, { where: { id: guideId, workspaceId, deletedAt: IsNull() } });
      if (!guide) throw new NotFoundError('Guide', guideId);
      const count = await tx.em.count(WrkGuideStepRecord, { where: { guideId } });
      const row = tx.em.create(WrkGuideStepRecord, {
        id: randomUUID(),
        guideId,
        title: body.title,
        body: body.body,
        position: count,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishGuide(actor: Actor, workspaceId: string, guideId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkGuideRecord, { where: { id: guideId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Guide', guideId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listBugs(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(WrkBugRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items };
    });
  }

  async createBug(actor: Actor, workspaceId: string, body: z.infer<typeof bugBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkBugRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        body: body.body,
        severity: body.severity,
        status: 'open',
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setBugStatus(actor: Actor, workspaceId: string, bugId: string, status: z.infer<typeof bugStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkBugRecord, { where: { id: bugId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Bug', bugId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  private async uniqueWriterSlug(tx: OrmTx, workspaceId: string, base: string, provided: boolean) {
    return this.uniqueSlug(base, provided, 'WRITER_SLUG', 'That document slug is already used', async (slugValue) =>
      Boolean(await tx.em.findOne(WrkWriterDocRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
  }

  private async uniqueOfficeSlug(tx: OrmTx, workspaceId: string, base: string, provided: boolean) {
    return this.uniqueSlug(base, provided, 'OFFICE_SLUG', 'That office slug is already used', async (slugValue) =>
      Boolean(await tx.em.findOne(WrkOfficeItemRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
  }

  private async uniqueSlug(
    base: string,
    provided: boolean,
    code: string,
    message: string,
    taken: (slugValue: string) => Promise<boolean>,
  ) {
    if (provided) {
      if (await taken(base)) throw new ConflictError(code, message);
      return base;
    }
    let candidate = base;
    for (let n = 2; n < 80; n += 1) {
      if (!(await taken(candidate))) return candidate;
      candidate = `${base.slice(0, 76)}-${n}`;
    }
    throw new ConflictError(code, message);
  }
}
