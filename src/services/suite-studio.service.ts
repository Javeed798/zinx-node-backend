import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import {
  AutProcessCaseRecord,
  AutProcessRecord,
  AutProcessStageRecord,
  CrmSmsMessageRecord,
  InsPrepJobRecord,
  SvcOncallPageRecord,
  SvcOncallRotationRecord,
  SvcQualityReviewRecord,
  WrkAppFieldRecord,
  WrkAppRecord,
  WrkAppSubmissionRecord,
  WrkMailDeliveryRecord,
} from '../persistence/suite-studio.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

const slug = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const appBody = z.object({
  name: z.string().trim().min(1).max(160),
  slug: slug.optional(),
  body: z.string().max(8000).default(''),
});
export const appFieldBody = z.object({
  label: z.string().trim().min(1).max(120),
  kind: z.enum(['text', 'email', 'number']).default('text'),
  required: z.boolean().default(false),
});
export const appSubmitBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(160),
  answers: z.record(z.string(), z.string().max(2000)).default({}),
});
export const mailBody = z.object({
  recipient: z.string().trim().email().max(160),
  subject: z.string().trim().min(1).max(200),
});
export const mailStatusBody = z.object({
  status: z.enum(['queued', 'delivered', 'bounced']),
});
export const smsBody = z.object({
  name: z.string().trim().min(1).max(160),
  body: z.string().max(480).default(''),
  audience: z.enum(['leads', 'customers', 'staff']).default('leads'),
});
export const smsStatusBody = z.object({
  status: z.enum(['draft', 'queued', 'sent']),
});
export const prepBody = z.object({
  name: z.string().trim().min(1).max(160),
  source: z.enum(['csv', 'table', 'manual']).default('csv'),
  rowsIn: z.number().int().min(0).max(1_000_000).default(0),
});
export const processBody = z.object({
  name: z.string().trim().min(1).max(160),
});
export const stageBody = z.object({
  name: z.string().trim().min(1).max(120),
});
export const caseBody = z.object({
  title: z.string().trim().min(1).max(160),
});
export const rotationBody = z.object({
  name: z.string().trim().min(1).max(120),
  owner: z.string().trim().min(1).max(120),
});
export const pageBody = z.object({
  summary: z.string().trim().min(1).max(240),
});
export const qualityBody = z.object({
  ticketRef: z.string().trim().min(1).max(80),
  reviewer: z.string().trim().min(1).max(120),
  score: z.number().int().min(1).max(5).default(3),
  notes: z.string().max(4000).default(''),
});

function slugify(value: string, fallback: string): string {
  const next = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return next || fallback;
}

export class SuiteStudioService {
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

  async listApps(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const apps = await tx.em.find(WrkAppRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const app of apps) {
        const fields = await tx.em.find(WrkAppFieldRecord, { where: { appId: app.id }, order: { position: 'ASC' } });
        const submissions = await tx.em.count(WrkAppSubmissionRecord, { where: { appId: app.id } });
        items.push({ ...app, publicPath: `/apps/${workspaceId}/${app.slug}`, fields, submissions });
      }
      return { items };
    });
  }

  async createApp(actor: Actor, workspaceId: string, body: z.infer<typeof appBody>) {
    return this.orm.run(async (tx) => {
      const nextSlug = await this.uniqueSlug(Boolean(body.slug), body.slug ?? slugify(body.name, 'app'), 'APP_SLUG', 'That app slug is already used', async (slugValue) =>
        Boolean(await tx.em.findOne(WrkAppRecord, { where: { workspaceId, slug: slugValue, deletedAt: IsNull() } })));
      const row = tx.em.create(WrkAppRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: nextSlug,
        body: body.body,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/apps/${workspaceId}/${row.slug}`, fields: [], submissions: 0 };
    });
  }

  async addAppField(actor: Actor, workspaceId: string, appId: string, body: z.infer<typeof appFieldBody>) {
    return this.orm.run(async (tx) => {
      const app = await tx.em.findOne(WrkAppRecord, { where: { id: appId, workspaceId, deletedAt: IsNull() } });
      if (!app) throw new NotFoundError('App', appId);
      const count = await tx.em.count(WrkAppFieldRecord, { where: { appId } });
      const row = tx.em.create(WrkAppFieldRecord, {
        id: randomUUID(),
        appId,
        label: body.label,
        kind: body.kind,
        required: body.required,
        position: count,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      app.updatedAt = new Date();
      await tx.em.save(app);
      return row;
    });
  }

  async publishApp(actor: Actor, workspaceId: string, appId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkAppRecord, { where: { id: appId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('App', appId);
      row.published = true;
      row.updatedAt = new Date();
      await tx.em.save(row);
      const fields = await tx.em.find(WrkAppFieldRecord, { where: { appId }, order: { position: 'ASC' } });
      return { ...row, publicPath: `/apps/${workspaceId}/${row.slug}`, fields };
    });
  }

  async publicApp(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkAppRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('App');
      const fields = await tx.em.find(WrkAppFieldRecord, { where: { appId: row.id }, order: { position: 'ASC' } });
      return {
        name: row.name,
        body: row.body,
        fields: fields.map((field) => ({ id: field.id, label: field.label, kind: field.kind, required: field.required })),
      };
    });
  }

  async submitApp(workspaceId: string, slugValue: string, body: z.infer<typeof appSubmitBody>) {
    return this.orm.run(async (tx) => {
      const app = await tx.em.findOne(WrkAppRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!app) throw new NotFoundError('App');
      const fields = await tx.em.find(WrkAppFieldRecord, { where: { appId: app.id } });
      for (const field of fields) {
        if (field.required && !(body.answers[field.id] ?? '').trim()) {
          throw new ValidationError({ field: field.label });
        }
      }
      const row = tx.em.create(WrkAppSubmissionRecord, {
        id: randomUUID(),
        appId: app.id,
        name: body.name,
        email: body.email,
        answers: body.answers,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, name: app.name };
    });
  }

  async listMail(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(WrkMailDeliveryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createMail(actor: Actor, workspaceId: string, body: z.infer<typeof mailBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkMailDeliveryRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        recipient: body.recipient,
        subject: body.subject,
        status: 'queued',
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setMailStatus(actor: Actor, workspaceId: string, mailId: string, status: z.infer<typeof mailStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkMailDeliveryRecord, { where: { id: mailId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Mail delivery', mailId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listSms(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(CrmSmsMessageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createSms(actor: Actor, workspaceId: string, body: z.infer<typeof smsBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmSmsMessageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        body: body.body,
        audience: body.audience,
        status: 'draft',
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setSmsStatus(actor: Actor, workspaceId: string, smsId: string, status: z.infer<typeof smsStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmSmsMessageRecord, { where: { id: smsId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('SMS', smsId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listPrep(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(InsPrepJobRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createPrep(actor: Actor, workspaceId: string, body: z.infer<typeof prepBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsPrepJobRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        source: body.source,
        rowsIn: body.rowsIn,
        rowsOut: 0,
        status: 'draft',
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async runPrep(actor: Actor, workspaceId: string, jobId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(InsPrepJobRecord, { where: { id: jobId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Prep job', jobId);
      row.status = 'ready';
      row.rowsOut = row.rowsIn;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listProcesses(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const processes = await tx.em.find(AutProcessRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const process of processes) {
        const stages = await tx.em.find(AutProcessStageRecord, { where: { processId: process.id }, order: { position: 'ASC' } });
        const cases = await tx.em.find(AutProcessCaseRecord, { where: { processId: process.id }, order: { updatedAt: 'DESC' } });
        items.push({ ...process, stages, cases });
      }
      return { items };
    });
  }

  async createProcess(actor: Actor, workspaceId: string, body: z.infer<typeof processBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(AutProcessRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, stages: [], cases: [] };
    });
  }

  async addStage(actor: Actor, workspaceId: string, processId: string, body: z.infer<typeof stageBody>) {
    return this.orm.run(async (tx) => {
      const process = await tx.em.findOne(AutProcessRecord, { where: { id: processId, workspaceId, deletedAt: IsNull() } });
      if (!process) throw new NotFoundError('Process', processId);
      const count = await tx.em.count(AutProcessStageRecord, { where: { processId } });
      const row = tx.em.create(AutProcessStageRecord, {
        id: randomUUID(),
        processId,
        name: body.name,
        position: count,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      process.updatedAt = new Date();
      await tx.em.save(process);
      return row;
    });
  }

  async startCase(actor: Actor, workspaceId: string, processId: string, body: z.infer<typeof caseBody>) {
    return this.orm.run(async (tx) => {
      const process = await tx.em.findOne(AutProcessRecord, { where: { id: processId, workspaceId, deletedAt: IsNull() } });
      if (!process) throw new NotFoundError('Process', processId);
      const first = await tx.em.findOne(AutProcessStageRecord, { where: { processId }, order: { position: 'ASC' } });
      const row = tx.em.create(AutProcessCaseRecord, {
        id: randomUUID(),
        processId,
        title: body.title,
        currentStageId: first?.id ?? null,
        status: 'open',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      process.updatedAt = new Date();
      await tx.em.save(process);
      return row;
    });
  }

  async advanceCase(actor: Actor, workspaceId: string, caseId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(AutProcessCaseRecord, { where: { id: caseId } });
      if (!row) throw new NotFoundError('Case', caseId);
      const process = await tx.em.findOne(AutProcessRecord, { where: { id: row.processId, workspaceId, deletedAt: IsNull() } });
      if (!process) throw new NotFoundError('Process');
      if (row.status === 'completed') return row;
      const stages = await tx.em.find(AutProcessStageRecord, { where: { processId: process.id }, order: { position: 'ASC' } });
      const index = stages.findIndex((stage) => stage.id === row.currentStageId);
      const next = stages[index + 1];
      if (!next) {
        row.status = 'completed';
        row.currentStageId = stages[stages.length - 1]?.id ?? row.currentStageId;
      } else {
        row.currentStageId = next.id;
      }
      row.updatedAt = new Date();
      await tx.em.save(row);
      process.updatedAt = new Date();
      await tx.em.save(process);
      return row;
    });
  }

  async listOncall(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rotations = await tx.em.find(SvcOncallRotationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const rotation of rotations) {
        const pages = await tx.em.find(SvcOncallPageRecord, { where: { rotationId: rotation.id }, order: { createdAt: 'DESC' } });
        items.push({ ...rotation, pages });
      }
      return { items };
    });
  }

  async createRotation(actor: Actor, workspaceId: string, body: z.infer<typeof rotationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcOncallRotationRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        owner: body.owner,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, pages: [] };
    });
  }

  async addPage(actor: Actor, workspaceId: string, rotationId: string, body: z.infer<typeof pageBody>) {
    return this.orm.run(async (tx) => {
      const rotation = await tx.em.findOne(SvcOncallRotationRecord, { where: { id: rotationId, workspaceId, deletedAt: IsNull() } });
      if (!rotation) throw new NotFoundError('Rotation', rotationId);
      const row = tx.em.create(SvcOncallPageRecord, {
        id: randomUUID(),
        rotationId,
        summary: body.summary,
        status: 'open',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      rotation.updatedAt = new Date();
      await tx.em.save(rotation);
      return row;
    });
  }

  async ackPage(actor: Actor, workspaceId: string, pageId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcOncallPageRecord, { where: { id: pageId } });
      if (!row) throw new NotFoundError('Page', pageId);
      const rotation = await tx.em.findOne(SvcOncallRotationRecord, { where: { id: row.rotationId, workspaceId, deletedAt: IsNull() } });
      if (!rotation) throw new NotFoundError('Rotation');
      row.status = 'acked';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listQuality(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(SvcQualityReviewRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return { items };
    });
  }

  async createQuality(actor: Actor, workspaceId: string, body: z.infer<typeof qualityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcQualityReviewRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        ticketRef: body.ticketRef,
        reviewer: body.reviewer,
        score: body.score,
        notes: body.notes,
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

  async closeQuality(actor: Actor, workspaceId: string, reviewId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SvcQualityReviewRecord, { where: { id: reviewId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Review', reviewId);
      row.status = 'closed';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }
}
