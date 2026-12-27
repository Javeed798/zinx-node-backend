import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCommitteeRecord,
  FinWriteoffRecord,
  MfgChangeoverRecord,
  PosDropRecord,
  ScmConsignmentRecord,
  SlsProformaRecord,
  StoreWrapRecord,
  SvcProblemRecord,
} from '../persistence/suite-vale.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const committeeBody = z.object({
  account: z.string().trim().min(1).max(160),
  member: z.string().trim().min(1).max(160),
});
export const proformaBody = z.object({
  customer: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(80),
});
export const problemBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  cause: z.string().trim().min(1).max(200),
});
export const dropBody = z.object({
  register: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(80),
});
export const wrapBody = z.object({
  document: z.string().trim().min(1).max(80),
  wrap: z.string().trim().min(1).max(160),
});
export const consignmentBody = z.object({
  vendor: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(160),
});
export const changeoverBody = z.object({
  line: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(200),
});
export const writeoffBody = z.object({
  invoice: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});

export class SuiteValeService {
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

  async listCommittee(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCommitteeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCommittee(actor: Actor, workspaceId: string, body: z.infer<typeof committeeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCommitteeRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        member: body.member,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async confirmCommittee(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Buying committee', CrmCommitteeRecord, 'confirmed');
  }

  async listProformas(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsProformaRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createProforma(actor: Actor, workspaceId: string, body: z.infer<typeof proformaBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsProformaRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueProforma(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Proforma', SlsProformaRecord, 'issued');
  }

  async listProblems(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcProblemRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createProblem(actor: Actor, workspaceId: string, body: z.infer<typeof problemBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcProblemRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        cause: body.cause,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async resolveProblem(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Problem record', SvcProblemRecord, 'resolved');
  }

  async listDrops(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosDropRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDrop(actor: Actor, workspaceId: string, body: z.infer<typeof dropBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosDropRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postDrop(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Cash drop', PosDropRecord, 'posted');
  }

  async listWraps(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreWrapRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWrap(actor: Actor, workspaceId: string, body: z.infer<typeof wrapBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreWrapRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        document: body.document,
        wrap: body.wrap,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async wrapOrder(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Gift wrap', StoreWrapRecord, 'wrapped');
  }

  async listConsignments(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmConsignmentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createConsignment(actor: Actor, workspaceId: string, body: z.infer<typeof consignmentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmConsignmentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        vendor: body.vendor,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async receiveConsignment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Consignment', ScmConsignmentRecord, 'received');
  }

  async listChangeovers(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgChangeoverRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createChangeover(actor: Actor, workspaceId: string, body: z.infer<typeof changeoverBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgChangeoverRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        line: body.line,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async completeChangeover(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Changeover', MfgChangeoverRecord, 'completed');
  }

  async listWriteoffs(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinWriteoffRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWriteoff(actor: Actor, workspaceId: string, body: z.infer<typeof writeoffBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinWriteoffRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        invoice: body.invoice,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postWriteoff(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Write-off', FinWriteoffRecord, 'posted');
  }
}
