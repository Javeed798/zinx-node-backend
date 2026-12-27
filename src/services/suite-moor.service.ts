import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmAdvocateRecord,
  InsAnomalyRecord,
  PeoAllowanceRecord,
  PosNosaleRecord,
  SlsDebitRecord,
  StoreNoteRecord,
  SvcChangeRecord,
  WrkCheckpointRecord,
} from '../persistence/suite-moor.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const advocateBody = z.object({
  account: z.string().trim().min(1).max(160),
  advocate: z.string().trim().min(1).max(160),
});
export const debitBody = z.object({
  customer: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(80),
});
export const changeBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  detail: z.string().trim().min(1).max(200),
});
export const nosaleBody = z.object({
  register: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});
export const noteBody = z.object({
  document: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(200),
});
export const allowanceBody = z.object({
  employee: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(80),
});
export const checkpointBody = z.object({
  project: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(200),
});
export const anomalyBody = z.object({
  metric: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(200),
});

export class SuiteMoorService {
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

  async listAdvocates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAdvocateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAdvocate(actor: Actor, workspaceId: string, body: z.infer<typeof advocateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAdvocateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        advocate: body.advocate,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listAdvocate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer advocate', CrmAdvocateRecord, 'listed');
  }

  async listDebits(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsDebitRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDebit(actor: Actor, workspaceId: string, body: z.infer<typeof debitBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsDebitRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueDebit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Debit note', SlsDebitRecord, 'issued');
  }

  async listChanges(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcChangeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createChange(actor: Actor, workspaceId: string, body: z.infer<typeof changeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcChangeRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        detail: body.detail,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async approveChange(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Change record', SvcChangeRecord, 'approved');
  }

  async listNosales(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosNosaleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createNosale(actor: Actor, workspaceId: string, body: z.infer<typeof nosaleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosNosaleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logNosale(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'No-sale', PosNosaleRecord, 'logged');
  }

  async listNotes(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreNoteRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createNote(actor: Actor, workspaceId: string, body: z.infer<typeof noteBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreNoteRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        document: body.document,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async attachNote(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Gift note', StoreNoteRecord, 'attached');
  }

  async listAllowances(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoAllowanceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAllowance(actor: Actor, workspaceId: string, body: z.infer<typeof allowanceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoAllowanceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async approveAllowance(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Allowance', PeoAllowanceRecord, 'approved');
  }

  async listCheckpoints(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkCheckpointRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCheckpoint(actor: Actor, workspaceId: string, body: z.infer<typeof checkpointBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkCheckpointRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        project: body.project,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postCheckpoint(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Checkpoint', WrkCheckpointRecord, 'posted');
  }

  async listAnomalies(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsAnomalyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAnomaly(actor: Actor, workspaceId: string, body: z.infer<typeof anomalyBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsAnomalyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        metric: body.metric,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async flagAnomaly(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Anomaly', InsAnomalyRecord, 'flagged');
  }
}
