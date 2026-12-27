import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import {
  CrmAcademyCourseRecord,
  CrmAcademyEnrollmentRecord,
  CrmLeadChannelRecord,
  CrmWebinarRecord,
  CrmWebinarRegistrationRecord,
  SvcItTicketRecord,
  SvcStatusIncidentRecord,
  SvcStatusPageRecord,
  SvcUptimeMonitorRecord,
  WrkPdfDocRecord,
  WrkPdfPageRecord,
} from '../persistence/suite-reach.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

const slug = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const pdfBody = z.object({
  title: z.string().trim().min(1).max(160),
  slug: slug.optional(),
});
export const pdfPageBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().max(20_000).default(''),
});
export const webinarBody = z.object({
  name: z.string().trim().min(1).max(160),
  slug: slug.optional(),
  startsAt: z.string().trim().min(1).max(40),
  body: z.string().max(8000).default(''),
});
export const registerBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(160),
});
export const academyBody = z.object({
  name: z.string().trim().min(1).max(160),
  slug: slug.optional(),
  audience: z.enum(['customers', 'partners', 'staff']).default('customers'),
  body: z.string().max(20_000).default(''),
});
export const leadChannelBody = z.object({
  name: z.string().trim().min(1).max(120),
  source: z.enum(['ads', 'social', 'marketplace', 'form', 'partner']),
});
export const statusPageBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug: slug.optional(),
  headline: z.string().trim().min(1).max(200).default('All systems operational'),
});
export const incidentBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().max(4000).default(''),
});
export const incidentStatusBody = z.object({
  status: z.enum(['investigating', 'identified', 'monitoring', 'resolved']),
});
export const itTicketBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().max(8000).default(''),
  requester: z.string().trim().min(1).max(120),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
});
export const itStatusBody = z.object({
  status: z.enum(['open', 'in_progress', 'resolved', 'closed']),
});
export const uptimeBody = z.object({
  name: z.string().trim().min(1).max(120),
  target: z.string().trim().min(1).max(300),
});
export const uptimeCheckBody = z.object({
  status: z.enum(['up', 'down']),
});

function slugify(value: string, fallback: string): string {
  const next = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return next || fallback;
}

export class SuiteReachService {
  constructor(private readonly orm: OrmUnitOfWork) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  private async uniqueSlug(
    provided: boolean,
    base: string,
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

  async listPdfs(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const docs = await tx.em.find(WrkPdfDocRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const doc of docs) {
        const pages = await tx.em.find(WrkPdfPageRecord, { where: { docId: doc.id }, order: { position: 'ASC' } });
        items.push({ ...doc, publicPath: `/pdf/${workspaceId}/${doc.slug}`, pages });
      }
      return { items };
    });
  }

  async createPdf(actor: Actor, workspaceId: string, body: z.infer<typeof pdfBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueSlug(Boolean(body.slug), body.slug ?? slugify(body.title, 'pdf'), 'PDF_SLUG', 'That PDF slug is already used', async (slugValue) =>
        Boolean(await tx.em.findOne(WrkPdfDocRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
      const row = tx.em.create(WrkPdfDocRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        slug: nextSlug,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/pdf/${workspaceId}/${row.slug}`, pages: [] };
    });
  }

  async addPdfPage(actor: Actor, workspaceId: string, docId: string, body: z.infer<typeof pdfPageBody>) {
    return this.orm.run(async (tx) => {
      const doc = await tx.em.findOne(WrkPdfDocRecord, { where: { id: docId, workspaceId, deletedAt: IsNull() } });
      if (!doc) throw new NotFoundError('PDF', docId);
      const count = await tx.em.count(WrkPdfPageRecord, { where: { docId } });
      const row = tx.em.create(WrkPdfPageRecord, {
        id: randomUUID(),
        docId,
        title: body.title,
        body: body.body,
        position: count,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      doc.updatedAt = new Date();
      await tx.em.save(doc);
      return row;
    });
  }

  async publishPdf(actor: Actor, workspaceId: string, docId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkPdfDocRecord, { where: { id: docId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('PDF', docId);
      row.published = true;
      row.updatedAt = new Date();
      await tx.em.save(row);
      const pages = await tx.em.find(WrkPdfPageRecord, { where: { docId }, order: { position: 'ASC' } });
      return { ...row, publicPath: `/pdf/${workspaceId}/${row.slug}`, pages };
    });
  }

  async publicPdf(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkPdfDocRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('PDF');
      const pages = await tx.em.find(WrkPdfPageRecord, { where: { docId: row.id }, order: { position: 'ASC' } });
      return { title: row.title, pages: pages.map((page) => ({ title: page.title, body: page.body })) };
    });
  }

  async listWebinars(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmWebinarRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { startsAt: 'ASC' } });
      const items = [];
      for (const row of rows) {
        const registrations = await tx.em.count(CrmWebinarRegistrationRecord, { where: { webinarId: row.id } });
        items.push({ ...row, publicPath: `/webinar/${workspaceId}/${row.slug}`, registrations });
      }
      return { items };
    });
  }

  async createWebinar(actor: Actor, workspaceId: string, body: z.infer<typeof webinarBody>) {
    return this.orm.run(async (tx) => {
      const startsAt = new Date(body.startsAt);
      if (Number.isNaN(startsAt.getTime())) throw new ValidationError({ startsAt: 'Enter a valid start time' });
      const nextSlug = await this.uniqueSlug(Boolean(body.slug), body.slug ?? slugify(body.name, 'webinar'), 'WEBINAR_SLUG', 'That webinar slug is already used', async (slugValue) =>
        Boolean(await tx.em.findOne(CrmWebinarRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
      const row = tx.em.create(CrmWebinarRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: nextSlug,
        startsAt,
        body: body.body,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/webinar/${workspaceId}/${row.slug}`, registrations: 0 };
    });
  }

  async publishWebinar(actor: Actor, workspaceId: string, webinarId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmWebinarRecord, { where: { id: webinarId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Webinar', webinarId);
      row.published = true;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/webinar/${workspaceId}/${row.slug}` };
    });
  }

  async publicWebinar(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(CrmWebinarRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Webinar');
      return { name: row.name, startsAt: row.startsAt, body: row.body };
    });
  }

  async registerWebinar(workspaceId: string, slugValue: string, body: z.infer<typeof registerBody>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmWebinarRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Webinar');
      const registration = tx.em.create(CrmWebinarRegistrationRecord, {
        id: randomUUID(),
        webinarId: row.id,
        name: body.name,
        email: body.email,
        createdAt: new Date(),
      });
      await tx.em.save(registration);
      return { ok: true, name: row.name };
    });
  }

  async listAcademy(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmAcademyCourseRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const row of rows) {
        const enrollments = await tx.em.count(CrmAcademyEnrollmentRecord, { where: { courseId: row.id } });
        items.push({ ...row, publicPath: `/academy/${workspaceId}/${row.slug}`, enrollments });
      }
      return { items };
    });
  }

  async createAcademy(actor: Actor, workspaceId: string, body: z.infer<typeof academyBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueSlug(Boolean(body.slug), body.slug ?? slugify(body.name, 'course'), 'ACADEMY_SLUG', 'That course slug is already used', async (slugValue) =>
        Boolean(await tx.em.findOne(CrmAcademyCourseRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
      const row = tx.em.create(CrmAcademyCourseRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: nextSlug,
        audience: body.audience,
        body: body.body,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/academy/${workspaceId}/${row.slug}`, enrollments: 0 };
    });
  }

  async publishAcademy(actor: Actor, workspaceId: string, courseId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmAcademyCourseRecord, { where: { id: courseId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Course', courseId);
      row.published = true;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/academy/${workspaceId}/${row.slug}` };
    });
  }

  async publicAcademy(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(CrmAcademyCourseRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Course');
      return { name: row.name, audience: row.audience, body: row.body };
    });
  }

  async enrollAcademy(workspaceId: string, slugValue: string, body: z.infer<typeof registerBody>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmAcademyCourseRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Course');
      const enrollment = tx.em.create(CrmAcademyEnrollmentRecord, {
        id: randomUUID(),
        courseId: row.id,
        name: body.name,
        email: body.email,
        createdAt: new Date(),
      });
      await tx.em.save(enrollment);
      return { ok: true, name: row.name };
    });
  }

  async listLeadChannels(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(CrmLeadChannelRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createLeadChannel(actor: Actor, workspaceId: string, body: z.infer<typeof leadChannelBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmLeadChannelRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        source: body.source,
        status: 'active',
        importedCount: 0,
        lastSyncedAt: null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async syncLeadChannel(actor: Actor, workspaceId: string, channelId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmLeadChannelRecord, { where: { id: channelId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Lead channel', channelId);
      if (row.status !== 'active') throw new ValidationError({ status: 'Resume the channel before syncing' });
      row.importedCount += 1;
      row.lastSyncedAt = new Date();
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listStatusPages(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const pages = await tx.em.find(SvcStatusPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const page of pages) {
        const incidents = await tx.em.find(SvcStatusIncidentRecord, { where: { pageId: page.id }, order: { createdAt: 'DESC' } });
        items.push({ ...page, publicPath: `/status/${workspaceId}/${page.slug}`, incidents });
      }
      return { items };
    });
  }

  async createStatusPage(actor: Actor, workspaceId: string, body: z.infer<typeof statusPageBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueSlug(Boolean(body.slug), body.slug ?? slugify(body.name, 'status'), 'STATUS_SLUG', 'That status slug is already used', async (slugValue) =>
        Boolean(await tx.em.findOne(SvcStatusPageRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
      const row = tx.em.create(SvcStatusPageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: nextSlug,
        headline: body.headline,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/status/${workspaceId}/${row.slug}`, incidents: [] };
    });
  }

  async addIncident(actor: Actor, workspaceId: string, pageId: string, body: z.infer<typeof incidentBody>) {
    return this.orm.run(async (tx) => {
      const page = await tx.em.findOne(SvcStatusPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Status page', pageId);
      const row = tx.em.create(SvcStatusIncidentRecord, {
        id: randomUUID(),
        pageId,
        title: body.title,
        body: body.body,
        status: 'investigating',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      page.headline = body.title;
      page.updatedAt = new Date();
      await tx.em.save(page);
      return row;
    });
  }

  async setIncidentStatus(actor: Actor, workspaceId: string, incidentId: string, status: z.infer<typeof incidentStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcStatusIncidentRecord, { where: { id: incidentId } });
      if (!row) throw new NotFoundError('Incident', incidentId);
      const page = await tx.em.findOne(SvcStatusPageRecord, { where: { id: row.pageId, workspaceId, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Status page');
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      if (status === 'resolved') {
        page.headline = 'All systems operational';
        page.updatedAt = new Date();
        await tx.em.save(page);
      }
      return row;
    });
  }

  async publishStatusPage(actor: Actor, workspaceId: string, pageId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcStatusPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Status page', pageId);
      row.published = true;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/status/${workspaceId}/${row.slug}` };
    });
  }

  async publicStatus(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(SvcStatusPageRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Status page');
      const incidents = await tx.em.find(SvcStatusIncidentRecord, { where: { pageId: row.id }, order: { createdAt: 'DESC' } });
      return {
        name: row.name,
        headline: row.headline,
        incidents: incidents.map((incident) => ({ title: incident.title, body: incident.body, status: incident.status })),
      };
    });
  }

  async listItTickets(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(SvcItTicketRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createItTicket(actor: Actor, workspaceId: string, body: z.infer<typeof itTicketBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcItTicketRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        body: body.body,
        requester: body.requester,
        priority: body.priority,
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

  async setItTicketStatus(actor: Actor, workspaceId: string, ticketId: string, status: z.infer<typeof itStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcItTicketRecord, { where: { id: ticketId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('IT ticket', ticketId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listUptime(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(SvcUptimeMonitorRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createUptime(actor: Actor, workspaceId: string, body: z.infer<typeof uptimeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcUptimeMonitorRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        target: body.target,
        status: 'unknown',
        lastCheckedAt: null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async checkUptime(actor: Actor, workspaceId: string, monitorId: string, status: z.infer<typeof uptimeCheckBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcUptimeMonitorRecord, { where: { id: monitorId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Monitor', monitorId);
      row.status = status;
      row.lastCheckedAt = new Date();
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }
}
