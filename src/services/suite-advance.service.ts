import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCustomFieldRecord,
  CrmEmailLogRecord,
  CrmSavedReportRecord,
  CrmSchedulerSlotRecord,
  FinRetainerRecord,
  InsRetentionRecord,
  SvcPlaybookRecord,
  WrkFormRecord,
} from '../persistence/suite-advance.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const customFieldBody = z.object({
  name: z.string().trim().min(1).max(160),
  entity: z.enum(['lead', 'contact', 'company', 'deal']).default('lead'),
  kind: z.enum(['text', 'number', 'date', 'list']).default('text'),
});
export const emailLogBody = z.object({
  contact: z.string().trim().min(1).max(160),
  direction: z.enum(['inbound', 'outbound']).default('outbound'),
  subject: z.string().trim().min(1).max(200),
});
export const schedulerBody = z.object({
  contact: z.string().trim().min(1).max(160),
  slot: z.string().trim().min(1).max(200),
  minutes: z.number().int().min(0).max(24 * 60).default(30),
});
export const savedReportBody = z.object({
  name: z.string().trim().min(1).max(160),
  source: z.string().trim().min(1).max(80).default('leads'),
  metric: z.string().trim().min(1).max(80).default('count'),
});
export const formBody = z.object({
  name: z.string().trim().min(1).max(160),
  fields: z.string().max(4000).default(''),
});
export const retainerBody = z.object({
  customer: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const retentionBody = z.object({
  name: z.string().trim().min(1).max(160),
  rate: z.number().int().min(0).max(100).default(0),
});
export const playbookBody = z.object({
  name: z.string().trim().min(1).max(160),
  body: z.string().max(8000).default(''),
});

export class SuiteAdvanceService {
  constructor(private readonly orm: OrmUnitOfWork) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  private stamp(actor: Actor, workspaceId: string, organizationId: string) {
    return {
      id: randomUUID(),
      organizationId,
      workspaceId,
      createdBy: actor.userId,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    };
  }

  private async setStatus<T extends { status: string; updatedAt: Date }>(
    workspaceId: string,
    id: string,
    resource: string,
    Record: new () => T,
    status: string,
  ) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(Record as never, { where: { id, workspaceId, deletedAt: IsNull() } as never });
      if (!row) throw new NotFoundError(resource, id);
      (row as T).status = status;
      (row as T).updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listFields(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCustomFieldRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createField(actor: Actor, workspaceId: string, body: z.infer<typeof customFieldBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCustomFieldRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        entity: body.entity,
        kind: body.kind,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateField(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Custom field', CrmCustomFieldRecord, 'live');
  }

  async listEmails(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmEmailLogRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createEmail(actor: Actor, workspaceId: string, body: z.infer<typeof emailLogBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmEmailLogRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        contact: body.contact,
        direction: body.direction,
        subject: body.subject,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logEmail(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Email log', CrmEmailLogRecord, 'logged');
  }

  async listSlots(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmSchedulerSlotRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSlot(actor: Actor, workspaceId: string, body: z.infer<typeof schedulerBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmSchedulerSlotRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        contact: body.contact,
        slot: body.slot,
        minutes: body.minutes,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async bookSlot(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Scheduler slot', CrmSchedulerSlotRecord, 'booked');
  }

  async listReports(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmSavedReportRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReport(actor: Actor, workspaceId: string, body: z.infer<typeof savedReportBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmSavedReportRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        source: body.source,
        metric: body.metric,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishReport(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Saved report', CrmSavedReportRecord, 'published');
  }

  async listForms(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkFormRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createForm(actor: Actor, workspaceId: string, body: z.infer<typeof formBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkFormRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        fields: body.fields,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishForm(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Form', WrkFormRecord, 'published');
  }

  async listRetainers(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinRetainerRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRetainer(actor: Actor, workspaceId: string, body: z.infer<typeof retainerBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinRetainerRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async receiveRetainer(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Retainer', FinRetainerRecord, 'received');
  }

  async listRetention(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsRetentionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRetention(actor: Actor, workspaceId: string, body: z.infer<typeof retentionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsRetentionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        rate: body.rate,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeRetention(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Retention rate', InsRetentionRecord, 'closed');
  }

  async listPlaybooks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcPlaybookRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPlaybook(actor: Actor, workspaceId: string, body: z.infer<typeof playbookBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcPlaybookRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async readyPlaybook(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Playbook', SvcPlaybookRecord, 'ready');
  }
}
