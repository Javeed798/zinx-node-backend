import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmReferralRecord,
  MfgToolingRecord,
  PosDiscountRecord,
  ScmAsnRecord,
  SlsSampleRecord,
  StoreRestockRecord,
  SvcLoanerRecord,
  WrkRetrospectiveRecord,
} from '../persistence/suite-harbor.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const referralBody = z.object({
  customer: z.string().trim().min(1).max(160),
  reward: z.string().trim().min(1).max(160),
});
export const sampleBody = z.object({
  recipient: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(160),
});
export const posDiscountBody = z.object({
  name: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});
export const restockBody = z.object({
  sku: z.string().trim().min(1).max(80),
  customer: z.string().trim().min(1).max(160),
});
export const asnBody = z.object({
  vendor: z.string().trim().min(1).max(160),
  window: z.string().trim().min(1).max(160),
});
export const toolingBody = z.object({
  tool: z.string().trim().min(1).max(160),
  workCenter: z.string().trim().min(1).max(160),
});
export const loanerBody = z.object({
  customer: z.string().trim().min(1).max(160),
  unit: z.string().trim().min(1).max(160),
});
export const retrospectiveBody = z.object({
  sprint: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(400),
});

export class SuiteHarborService {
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

  async listReferrals(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmReferralRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReferral(actor: Actor, workspaceId: string, body: z.infer<typeof referralBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmReferralRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        reward: body.reward,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateReferral(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer referral', CrmReferralRecord, 'live');
  }

  async listSamples(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsSampleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSample(actor: Actor, workspaceId: string, body: z.infer<typeof sampleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsSampleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        recipient: body.recipient,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async shipSample(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Sample', SlsSampleRecord, 'shipped');
  }

  async listDiscounts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosDiscountRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDiscount(actor: Actor, workspaceId: string, body: z.infer<typeof posDiscountBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosDiscountRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateDiscount(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till discount', PosDiscountRecord, 'live');
  }

  async listRestock(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreRestockRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRestock(actor: Actor, workspaceId: string, body: z.infer<typeof restockBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreRestockRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        sku: body.sku,
        customer: body.customer,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async notifyRestock(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Restock alert', StoreRestockRecord, 'notified');
  }

  async listAsn(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmAsnRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAsn(actor: Actor, workspaceId: string, body: z.infer<typeof asnBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmAsnRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        vendor: body.vendor,
        window: body.window,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async receiveAsn(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Advance notice', ScmAsnRecord, 'received');
  }

  async listTooling(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgToolingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTooling(actor: Actor, workspaceId: string, body: z.infer<typeof toolingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgToolingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        tool: body.tool,
        workCenter: body.workCenter,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueTooling(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Tooling', MfgToolingRecord, 'issued');
  }

  async listLoaners(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcLoanerRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createLoaner(actor: Actor, workspaceId: string, body: z.infer<typeof loanerBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcLoanerRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        unit: body.unit,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueLoaner(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Loaner', SvcLoanerRecord, 'issued');
  }

  async listRetrospectives(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkRetrospectiveRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRetrospective(actor: Actor, workspaceId: string, body: z.infer<typeof retrospectiveBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkRetrospectiveRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        sprint: body.sprint,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeRetrospective(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Retrospective', WrkRetrospectiveRecord, 'closed');
  }
}
