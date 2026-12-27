import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmReferenceRecord,
  FinChargebackRecord,
  MfgClearanceRecord,
  PosVoidRecord,
  ScmRecallRecord,
  SlsDisputeRecord,
  StoreRegistryRecord,
  SvcKnownErrorRecord,
} from '../persistence/suite-cove.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const referenceBody = z.object({
  account: z.string().trim().min(1).max(160),
  contact: z.string().trim().min(1).max(160),
});
export const disputeBody = z.object({
  invoice: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});
export const knownErrorBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  workaround: z.string().trim().min(1).max(200),
});
export const voidBody = z.object({
  register: z.string().trim().min(1).max(80),
  receipt: z.string().trim().min(1).max(80),
});
export const registryBody = z.object({
  customer: z.string().trim().min(1).max(160),
  event: z.string().trim().min(1).max(160),
});
export const recallBody = z.object({
  lot: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});
export const clearanceBody = z.object({
  line: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(200),
});
export const chargebackBody = z.object({
  payment: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});

export class SuiteCoveService {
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

  async listReferences(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmReferenceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReference(actor: Actor, workspaceId: string, body: z.infer<typeof referenceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmReferenceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        contact: body.contact,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async confirmReference(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer reference', CrmReferenceRecord, 'confirmed');
  }

  async listDisputes(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsDisputeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDispute(actor: Actor, workspaceId: string, body: z.infer<typeof disputeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsDisputeRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        invoice: body.invoice,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async fileDispute(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Invoice dispute', SlsDisputeRecord, 'filed');
  }

  async listKnownErrors(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcKnownErrorRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createKnownError(actor: Actor, workspaceId: string, body: z.infer<typeof knownErrorBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcKnownErrorRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        workaround: body.workaround,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishKnownError(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Known error', SvcKnownErrorRecord, 'published');
  }

  async listVoids(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosVoidRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createVoid(actor: Actor, workspaceId: string, body: z.infer<typeof voidBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosVoidRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        receipt: body.receipt,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async voidReceipt(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till void', PosVoidRecord, 'voided');
  }

  async listRegistries(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreRegistryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRegistry(actor: Actor, workspaceId: string, body: z.infer<typeof registryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreRegistryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        event: body.event,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listRegistry(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Gift registry', StoreRegistryRecord, 'listed');
  }

  async listRecalls(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmRecallRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRecall(actor: Actor, workspaceId: string, body: z.infer<typeof recallBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmRecallRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        lot: body.lot,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async recallLot(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Lot recall', ScmRecallRecord, 'recalled');
  }

  async listClearances(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgClearanceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createClearance(actor: Actor, workspaceId: string, body: z.infer<typeof clearanceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgClearanceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        line: body.line,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async clearLine(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Line clearance', MfgClearanceRecord, 'cleared');
  }

  async listChargebacks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinChargebackRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createChargeback(actor: Actor, workspaceId: string, body: z.infer<typeof chargebackBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinChargebackRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        payment: body.payment,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postChargeback(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Chargeback', FinChargebackRecord, 'posted');
  }
}
