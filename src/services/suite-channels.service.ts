import { randomBytes, randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CrmLandingPageRecord } from '../persistence/growth.records.js';
import {
  CrmEventRecord,
  CrmEventRegistrationRecord,
  CrmLegalContractRecord,
  CrmPageHitRecord,
  CrmSocialChannelRecord,
  CrmSocialPostRecord,
  PeoLearningAssessmentRecord,
  PeoLearningAttemptRecord,
  PeoLearningCertificateRecord,
  PeoStaffingPlacementRecord,
  SlsUsageMeterRecord,
  SlsUsageRecord,
  SvcAssistSessionRecord,
  SvcCallRecord,
  WrkMailMessageRecord,
  WrkRoomRecord,
  WrkTableRecord,
  WrkTableRowRecord,
  type LearningQuestion,
} from '../persistence/suite-channels.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { Actor } from '../types/actor.js';

const slug = z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const socialChannelBody = z.object({
  name: z.string().trim().min(1).max(120),
  network: z.enum(['linkedin', 'x', 'facebook', 'instagram', 'youtube']),
  handle: z.string().trim().min(1).max(80),
});
export const socialPostBody = z.object({
  channelId: z.string().uuid(),
  body: z.string().trim().min(1).max(4000),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export const eventBody = z.object({
  name: z.string().trim().min(1).max(160),
  slug,
  kind: z.enum(['event', 'webinar']).default('event'),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  venue: z.string().trim().max(200).nullable().optional(),
  description: z.string().trim().max(8000).nullable().optional(),
  capacity: z.coerce.number().int().min(1).max(100000).nullable().optional(),
  published: z.boolean().default(true),
});
export const eventRegisterBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(200),
});
export const legalContractBody = z.object({
  title: z.string().trim().min(1).max(200),
  counterparty: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(40000),
  startsOn: isoDate.nullable().optional(),
  endsOn: isoDate.nullable().optional(),
});
export const mailBody = z.object({
  toAddress: z.string().trim().email().max(200),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  folder: z.enum(['inbox', 'sent', 'drafts']).default('sent'),
  fromAddress: z.string().trim().max(200).optional(),
});
export const roomBody = z.object({
  name: z.string().trim().min(1).max(160),
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export const tableBody = z.object({
  name: z.string().trim().min(1).max(120),
  columns: z.array(z.object({
    key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/),
    label: z.string().trim().min(1).max(80),
    type: z.enum(['text', 'number', 'date']).default('text'),
  })).min(1).max(20),
});
export const tableRowBody = z.object({ values: z.record(z.string(), z.string().max(2000)) });
export const callBody = z.object({
  direction: z.enum(['inbound', 'outbound']),
  caller: z.string().trim().min(1).max(80),
  callee: z.string().trim().min(1).max(80),
  status: z.enum(['queued', 'ringing', 'in_progress', 'completed', 'missed', 'abandoned']).default('queued'),
  durationSeconds: z.coerce.number().int().min(0).max(86400).default(0),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export const callPatch = z.object({
  status: z.enum(['queued', 'ringing', 'in_progress', 'completed', 'missed', 'abandoned']).optional(),
  durationSeconds: z.coerce.number().int().min(0).max(86400).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export const assistBody = z.object({
  customerName: z.string().trim().min(1).max(120),
  customerEmail: z.string().trim().email().max(200).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export const assessmentBody = z.object({
  courseId: z.string().uuid(),
  title: z.string().trim().min(1).max(160),
  passScore: z.coerce.number().int().min(1).max(100).default(70),
  questions: z.array(z.object({
    prompt: z.string().trim().min(1).max(400),
    options: z.array(z.string().trim().min(1).max(120)).min(2).max(6),
    answer: z.string().trim().min(1).max(120),
  })).min(1).max(30),
});
export const attemptBody = z.object({
  employeeId: z.string().uuid(),
  answers: z.record(z.string(), z.string().max(120)),
});
export const staffingBody = z.object({
  workerName: z.string().trim().min(1).max(120),
  clientName: z.string().trim().min(1).max(120),
  roleTitle: z.string().trim().min(1).max(120),
  billRate: z.coerce.number().min(0).max(1_000_000),
  payRate: z.coerce.number().min(0).max(1_000_000),
  startsOn: isoDate,
  endsOn: isoDate.nullable().optional(),
});
export const meterBody = z.object({
  name: z.string().trim().min(1).max(120),
  unit: z.string().trim().min(1).max(40),
  price: z.coerce.number().min(0).max(1_000_000),
});
export const usageBody = z.object({
  customerName: z.string().trim().min(1).max(160),
  quantity: z.coerce.number().positive().max(1_000_000_000),
});

export class SuiteChannelsService {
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

  async listChannels(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const channels = await tx.em.find(CrmSocialChannelRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const posts = await tx.em.find(CrmSocialPostRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { channels, posts };
    });
  }

  async createChannel(actor: Actor, workspaceId: string, body: z.infer<typeof socialChannelBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmSocialChannelRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        network: body.network,
        handle: body.handle,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async createPost(actor: Actor, workspaceId: string, body: z.infer<typeof socialPostBody>) {
    return this.orm.run(async (tx) => {
      const channel = await tx.em.findOne(CrmSocialChannelRecord, { where: { id: body.channelId, workspaceId, deletedAt: IsNull() } });
      if (!channel) throw new NotFoundError('Channel', body.channelId);
      const now = new Date();
      const scheduled = body.scheduledAt ? new Date(body.scheduledAt) : null;
      const row = tx.em.create(CrmSocialPostRecord, {
        id: randomUUID(),
        organizationId: channel.organizationId,
        workspaceId,
        channelId: channel.id,
        body: body.body,
        status: scheduled && scheduled.getTime() > now.getTime() ? 'scheduled' : 'draft',
        scheduledAt: scheduled,
        publishedAt: null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishPost(actor: Actor, workspaceId: string, postId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmSocialPostRecord, { where: { id: postId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Post', postId);
      row.status = 'published';
      row.publishedAt = new Date();
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listEvents(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmEventRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { startsAt: 'DESC' } });
      const items = [];
      for (const row of rows) {
        const registrations = await tx.em.count(CrmEventRegistrationRecord, { where: { eventId: row.id } });
        items.push({ ...row, registrations, publicPath: `/e/${workspaceId}/${row.slug}` });
      }
      return { items };
    });
  }

  async createEvent(actor: Actor, workspaceId: string, body: z.infer<typeof eventBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em
        .createQueryBuilder(CrmEventRecord, 'e')
        .where('e.workspace_id = :workspaceId AND lower(e.slug) = :slug AND e.deleted_at IS NULL', { workspaceId, slug: body.slug })
        .getOne();
      if (existing) throw new ConflictError('EVENT_SLUG', 'An event already uses this slug');
      const now = new Date();
      const row = tx.em.create(CrmEventRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        kind: body.kind,
        startsAt: new Date(body.startsAt),
        endsAt: body.endsAt ? new Date(body.endsAt) : null,
        venue: body.venue ?? null,
        description: body.description ?? null,
        capacity: body.capacity ?? null,
        published: body.published,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/e/${workspaceId}/${row.slug}` };
    });
  }

  async publishEvent(actor: Actor, workspaceId: string, eventId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmEventRecord, { where: { id: eventId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Event', eventId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async publicEvent(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em
        .createQueryBuilder(CrmEventRecord, 'e')
        .where('e.workspace_id = :workspaceId AND lower(e.slug) = :slug AND e.deleted_at IS NULL AND e.published = true', {
          workspaceId,
          slug: slugValue.toLowerCase(),
        })
        .getOne();
      if (!row) throw new NotFoundError('Event');
      const registrations = await tx.em.count(CrmEventRegistrationRecord, { where: { eventId: row.id, status: 'registered' } });
      return {
        name: row.name,
        kind: row.kind,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        venue: row.venue,
        description: row.description,
        capacity: row.capacity,
        registrations,
      };
    });
  }

  async registerEvent(workspaceId: string, slugValue: string, body: z.infer<typeof eventRegisterBody>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em
        .createQueryBuilder(CrmEventRecord, 'e')
        .where('e.workspace_id = :workspaceId AND lower(e.slug) = :slug AND e.deleted_at IS NULL AND e.published = true', {
          workspaceId,
          slug: slugValue.toLowerCase(),
        })
        .getOne();
      if (!row) throw new NotFoundError('Event');
      const taken = await tx.em.count(CrmEventRegistrationRecord, { where: { eventId: row.id, status: 'registered' } });
      if (row.capacity !== null && taken >= row.capacity) throw new ConflictError('EVENT_FULL', 'This event is full');
      const existing = await tx.em
        .createQueryBuilder(CrmEventRegistrationRecord, 'r')
        .where('r.event_id = :eventId AND lower(r.email) = :email', { eventId: row.id, email: body.email.toLowerCase() })
        .getOne();
      if (existing && existing.status !== 'cancelled') throw new ConflictError('ALREADY_REGISTERED', 'This email is already registered');
      if (existing) {
        existing.status = 'registered';
        existing.name = body.name;
        await tx.em.save(existing);
        return existing;
      }
      const registration = tx.em.create(CrmEventRegistrationRecord, {
        id: randomUUID(),
        eventId: row.id,
        name: body.name,
        email: body.email.toLowerCase(),
        status: 'registered',
        createdAt: new Date(),
      });
      await tx.em.save(registration);
      return registration;
    });
  }

  async recordPageHit(workspaceId: string, slugValue: string, referrer: string | null) {
    return this.orm.run(async (tx) => {
      const page = await tx.em
        .createQueryBuilder(CrmLandingPageRecord, 'p')
        .where('p.workspace_id = :workspaceId AND lower(p.slug) = :slug AND p.deleted_at IS NULL AND p.published = true', {
          workspaceId,
          slug: slugValue.toLowerCase(),
        })
        .getOne();
      if (!page) throw new NotFoundError('Landing page');
      await tx.em.save(tx.em.create(CrmPageHitRecord, {
        id: randomUUID(),
        workspaceId,
        pageId: page.id,
        path: `/p/${workspaceId}/${page.slug}`,
        referrer,
        createdAt: new Date(),
      }));
      return { ok: true };
    });
  }

  async pageAnalytics(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const pages = await tx.em.find(CrmLandingPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const page of pages) {
        const views = await tx.em.count(CrmPageHitRecord, { where: { pageId: page.id } });
        items.push({ id: page.id, name: page.name, slug: page.slug, published: page.published, views });
      }
      return { items };
    });
  }

  async listContracts(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmLegalContractRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createContract(actor: Actor, workspaceId: string, body: z.infer<typeof legalContractBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CrmLegalContractRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        counterparty: body.counterparty,
        body: body.body,
        status: 'draft',
        startsOn: body.startsOn ?? null,
        endsOn: body.endsOn ?? null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setContractStatus(actor: Actor, workspaceId: string, contractId: string, status: string) {
    const allowed = ['draft', 'in_review', 'signed', 'expired', 'terminated'];
    if (!allowed.includes(status)) throw new ValidationError({ status: 'Invalid contract status' });
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmLegalContractRecord, { where: { id: contractId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Contract', contractId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listMail(actor: Actor, workspaceId: string, folder: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkMailMessageRecord, {
        where: { workspaceId, folder, deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      }),
    }));
  }

  async sendMail(actor: Actor, workspaceId: string, body: z.infer<typeof mailBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkMailMessageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        folder: body.folder,
        fromAddress: body.fromAddress ?? 'workspace@holqen.local',
        toAddress: body.toAddress,
        subject: body.subject,
        body: body.body,
        readAt: body.folder === 'sent' ? new Date() : null,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async markMailRead(actor: Actor, workspaceId: string, messageId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkMailMessageRecord, { where: { id: messageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Message', messageId);
      row.readAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listRooms(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(WrkRoomRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: rows.map((row) => ({ ...row, publicPath: `/meet/${row.publicToken}` })) };
    });
  }

  async createRoom(actor: Actor, workspaceId: string, body: z.infer<typeof roomBody>) {
    return this.orm.run(async (tx) => {
      const token = randomUUID();
      const row = tx.em.create(WrkRoomRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        publicToken: token,
        joinUrl: `https://meet.jit.si/holqen-${token}`,
        startsAt: body.startsAt ? new Date(body.startsAt) : null,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/meet/${token}` };
    });
  }

  async publicRoom(token: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkRoomRecord, { where: { publicToken: token, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Room');
      return { name: row.name, joinUrl: row.joinUrl, startsAt: row.startsAt };
    });
  }

  async listTables(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkTableRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createTable(actor: Actor, workspaceId: string, body: z.infer<typeof tableBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(WrkTableRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        columns: body.columns,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async tableDetail(actor: Actor, workspaceId: string, tableId: string) {
    return this.orm.read(async (tx) => {
      const table = await tx.em.findOne(WrkTableRecord, { where: { id: tableId, workspaceId, deletedAt: IsNull() } });
      if (!table) throw new NotFoundError('Table', tableId);
      const rows = await tx.em.find(WrkTableRowRecord, { where: { tableId }, order: { createdAt: 'DESC' } });
      return { ...table, rows };
    });
  }

  async addTableRow(actor: Actor, workspaceId: string, tableId: string, body: z.infer<typeof tableRowBody>) {
    return this.orm.run(async (tx) => {
      const table = await tx.em.findOne(WrkTableRecord, { where: { id: tableId, workspaceId, deletedAt: IsNull() } });
      if (!table) throw new NotFoundError('Table', tableId);
      const now = new Date();
      const row = tx.em.create(WrkTableRowRecord, {
        id: randomUUID(),
        tableId,
        values: body.values,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listCalls(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcCallRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createCall(actor: Actor, workspaceId: string, body: z.infer<typeof callBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(SvcCallRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        direction: body.direction,
        caller: body.caller,
        callee: body.callee,
        status: body.status,
        durationSeconds: body.durationSeconds,
        notes: body.notes ?? null,
        ticketId: null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async updateCall(actor: Actor, workspaceId: string, callId: string, body: z.infer<typeof callPatch>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcCallRecord, { where: { id: callId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Call', callId);
      if (body.status) row.status = body.status;
      if (body.durationSeconds !== undefined) row.durationSeconds = body.durationSeconds;
      if (body.notes !== undefined) row.notes = body.notes;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listAssist(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(SvcAssistSessionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: rows.map((row) => ({ ...row, publicPath: `/assist/${row.code}` })) };
    });
  }

  async createAssist(actor: Actor, workspaceId: string, body: z.infer<typeof assistBody>) {
    return this.orm.run(async (tx) => {
      const code = randomBytes(3).toString('hex').toUpperCase();
      const now = new Date();
      const row = tx.em.create(SvcAssistSessionRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        code,
        customerName: body.customerName,
        customerEmail: body.customerEmail ?? null,
        status: 'waiting',
        notes: body.notes ?? null,
        sharing: false,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/assist/${code}` };
    });
  }

  async setAssistStatus(actor: Actor, workspaceId: string, sessionId: string, status: string) {
    if (!['waiting', 'live', 'ended'].includes(status)) throw new ValidationError({ status: 'Invalid session status' });
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcAssistSessionRecord, { where: { id: sessionId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Assist session', sessionId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async publicAssist(code: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(SvcAssistSessionRecord, { where: { code: code.toUpperCase(), deletedAt: IsNull() } });
      if (!row || row.status === 'ended') throw new NotFoundError('Assist session');
      return { code: row.code, customerName: row.customerName, status: row.status, sharing: row.sharing };
    });
  }

  async listAssessments(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoLearningAssessmentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createAssessment(actor: Actor, workspaceId: string, body: z.infer<typeof assessmentBody>) {
    return this.orm.run(async (tx) => {
      const courses = await tx.sql.query<{ id: string }>(
        `SELECT id FROM peo_learning_courses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.courseId, workspaceId],
      );
      if (!courses[0]) throw new NotFoundError('Course', body.courseId);
      for (const question of body.questions) {
        if (!question.options.includes(question.answer)) throw new ValidationError({ answer: 'Answer must be one of the options' });
      }
      const row = tx.em.create(PeoLearningAssessmentRecord, {
        id: randomUUID(),
        workspaceId,
        courseId: body.courseId,
        title: body.title,
        passScore: body.passScore,
        questions: body.questions,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async submitAttempt(actor: Actor, workspaceId: string, assessmentId: string, body: z.infer<typeof attemptBody>) {
    return this.orm.run(async (tx) => {
      const assessment = await tx.em.findOne(PeoLearningAssessmentRecord, { where: { id: assessmentId, workspaceId, deletedAt: IsNull() } });
      if (!assessment) throw new NotFoundError('Assessment', assessmentId);
      const employee = await tx.sql.query<{ id: string }>(
        `SELECT id FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.employeeId, workspaceId],
      );
      if (!employee[0]) throw new NotFoundError('Employee', body.employeeId);
      const questions = assessment.questions as LearningQuestion[];
      let correct = 0;
      questions.forEach((question, index) => {
        if ((body.answers[String(index)] ?? '') === question.answer) correct += 1;
      });
      const score = questions.length === 0 ? 0 : Math.round((correct / questions.length) * 100);
      const passed = score >= assessment.passScore;
      const attempt = tx.em.create(PeoLearningAttemptRecord, {
        id: randomUUID(),
        assessmentId,
        employeeId: body.employeeId,
        answers: body.answers,
        score,
        passed,
        createdAt: new Date(),
      });
      await tx.em.save(attempt);
      let certificate: PeoLearningCertificateRecord | null = null;
      if (passed) {
        const existing = await tx.em.findOne(PeoLearningCertificateRecord, {
          where: { courseId: assessment.courseId, employeeId: body.employeeId },
        });
        if (existing) certificate = existing;
        else {
          certificate = tx.em.create(PeoLearningCertificateRecord, {
            id: randomUUID(),
            workspaceId,
            courseId: assessment.courseId,
            employeeId: body.employeeId,
            code: randomBytes(5).toString('hex').toUpperCase(),
            issuedAt: new Date(),
          });
          await tx.em.save(certificate);
        }
      }
      return { attempt, certificate };
    });
  }

  async listCertificates(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoLearningCertificateRecord, { where: { workspaceId }, order: { issuedAt: 'DESC' } }),
    }));
  }

  async publicCertificate(code: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(PeoLearningCertificateRecord, { where: { code: code.toUpperCase() } });
      if (!row) throw new NotFoundError('Certificate');
      const course = await tx.sql.query<{ title: string }>(`SELECT title FROM peo_learning_courses WHERE id = $1`, [row.courseId]);
      return { code: row.code, course: course[0]?.title ?? 'Course', issuedAt: row.issuedAt };
    });
  }

  async listStaffing(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoStaffingPlacementRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createStaffing(actor: Actor, workspaceId: string, body: z.infer<typeof staffingBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(PeoStaffingPlacementRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        workerName: body.workerName,
        clientName: body.clientName,
        roleTitle: body.roleTitle,
        billRate: body.billRate.toFixed(2),
        payRate: body.payRate.toFixed(2),
        startsOn: body.startsOn,
        endsOn: body.endsOn ?? null,
        status: 'open',
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setStaffingStatus(actor: Actor, workspaceId: string, placementId: string, status: string) {
    if (!['open', 'active', 'ended'].includes(status)) throw new ValidationError({ status: 'Invalid placement status' });
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PeoStaffingPlacementRecord, { where: { id: placementId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Placement', placementId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listMeters(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const meters = await tx.em.find(SlsUsageMeterRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const meter of meters) {
        const records = await tx.em.find(SlsUsageRecord, { where: { meterId: meter.id }, order: { occurredAt: 'DESC' } });
        const unbilled = records.filter((row) => !row.billed).reduce((sum, row) => sum + Number(row.quantity) * Number(meter.price), 0);
        items.push({ ...meter, records, unbilled: Number(unbilled.toFixed(2)) });
      }
      return { items };
    });
  }

  async createMeter(actor: Actor, workspaceId: string, body: z.infer<typeof meterBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsUsageMeterRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        unit: body.unit,
        price: body.price.toFixed(4),
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async recordUsage(actor: Actor, workspaceId: string, meterId: string, body: z.infer<typeof usageBody>) {
    return this.orm.run(async (tx) => {
      const meter = await tx.em.findOne(SlsUsageMeterRecord, { where: { id: meterId, workspaceId, deletedAt: IsNull() } });
      if (!meter) throw new NotFoundError('Meter', meterId);
      const row = tx.em.create(SlsUsageRecord, {
        id: randomUUID(),
        meterId,
        customerName: body.customerName,
        quantity: body.quantity.toFixed(4),
        occurredAt: new Date(),
        billed: false,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async billUsage(actor: Actor, workspaceId: string, meterId: string) {
    return this.orm.run(async (tx) => {
      const meter = await tx.em.findOne(SlsUsageMeterRecord, { where: { id: meterId, workspaceId, deletedAt: IsNull() } });
      if (!meter) throw new NotFoundError('Meter', meterId);
      const records = await tx.em.find(SlsUsageRecord, { where: { meterId, billed: false } });
      const amount = records.reduce((sum, row) => sum + Number(row.quantity) * Number(meter.price), 0);
      for (const row of records) {
        row.billed = true;
        await tx.em.save(row);
      }
      return { billed: records.length, amount: Number(amount.toFixed(2)) };
    });
  }
}
