import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmActionPlanRecord,
  FinBankTransferRecord,
  MfgBatchRecord,
  PosPayoutRecord,
  ScmExpiryRecord,
  SlsPickExceptionRecord,
  StoreCareRecord,
  SvcWindowRecord,
} from '../persistence/suite-glacier.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const actionPlanBody = z.object({
  account: z.string().trim().min(1).max(160),
  plan: z.string().trim().min(1).max(200),
});
export const pickExceptionBody = z.object({
  order: z.string().trim().min(1).max(80),
  shortage: z.string().trim().min(1).max(200),
});
export const windowBody = z.object({
  asset: z.string().trim().min(1).max(160),
  slot: z.string().trim().min(1).max(160),
});
export const payoutBody = z.object({
  register: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(40),
});
export const careBody = z.object({
  product: z.string().trim().min(1).max(160),
  care: z.string().trim().min(1).max(200),
});
export const expiryBody = z.object({
  lot: z.string().trim().min(1).max(80),
  expiry: z.string().trim().min(1).max(80),
});
export const batchBody = z.object({
  job: z.string().trim().min(1).max(80),
  batch: z.string().trim().min(1).max(160),
});
export const bankTransferBody = z.object({
  account: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteGlacierService {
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

  async listActionPlans(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmActionPlanRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createActionPlan(actor: Actor, workspaceId: string, body: z.infer<typeof actionPlanBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmActionPlanRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        plan: body.plan,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async agreeActionPlan(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Mutual action plan', CrmActionPlanRecord, 'agreed');
  }

  async listPickExceptions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: (await tx.em.find(SlsPickExceptionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } })).map((row) => ({
        ...row,
        order: row.orderRef,
      })),
    }));
  }

  async createPickException(actor: Actor, workspaceId: string, body: z.infer<typeof pickExceptionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsPickExceptionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        orderRef: body.order,
        shortage: body.shortage,
        status: 'draft',
      });
      await tx.em.save(row);
      return { ...row, order: row.orderRef };
    });
  }

  async logPickException(_actor: Actor, workspaceId: string, id: string) {
    const row = await this.setStatus(workspaceId, id, 'Pick exception', SlsPickExceptionRecord, 'logged');
    return { ...row, order: row.orderRef };
  }

  async listWindows(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcWindowRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWindow(actor: Actor, workspaceId: string, body: z.infer<typeof windowBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcWindowRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        asset: body.asset,
        slot: body.slot,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async scheduleWindow(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Maintenance window', SvcWindowRecord, 'scheduled');
  }

  async listPayouts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosPayoutRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPayout(actor: Actor, workspaceId: string, body: z.infer<typeof payoutBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosPayoutRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postPayout(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Paid out', PosPayoutRecord, 'posted');
  }

  async listCare(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreCareRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCare(actor: Actor, workspaceId: string, body: z.infer<typeof careBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreCareRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        care: body.care,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishCare(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Care guide', StoreCareRecord, 'published');
  }

  async listExpiry(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmExpiryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createExpiry(actor: Actor, workspaceId: string, body: z.infer<typeof expiryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmExpiryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        lot: body.lot,
        expiry: body.expiry,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async flagExpiry(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Expiry alert', ScmExpiryRecord, 'flagged');
  }

  async listBatches(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgBatchRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBatch(actor: Actor, workspaceId: string, body: z.infer<typeof batchBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgBatchRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        job: body.job,
        batch: body.batch,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async releaseBatch(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Batch record', MfgBatchRecord, 'released');
  }

  async listBankTransfers(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinBankTransferRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBankTransfer(actor: Actor, workspaceId: string, body: z.infer<typeof bankTransferBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinBankTransferRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async sendBankTransfer(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Bank transfer', FinBankTransferRecord, 'sent');
  }
}
