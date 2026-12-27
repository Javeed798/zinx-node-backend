import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmReviewRecord,
  FinDepositRecord,
  MfgHandoverRecord,
  PeoMileageRecord,
  PosLayawayRecord,
  ScmPalletRecord,
  SlsHoldRecord,
  StorePickupRecord,
} from '../persistence/suite-beacon.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const reviewBody = z.object({
  account: z.string().trim().min(1).max(160),
  period: z.string().trim().min(1).max(80),
});
export const holdBody = z.object({
  customer: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(200),
});
export const layawayBody = z.object({
  customer: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(160),
});
export const pickupBody = z.object({
  customer: z.string().trim().min(1).max(160),
  slot: z.string().trim().min(1).max(80),
});
export const palletBody = z.object({
  pallet: z.string().trim().min(1).max(80),
  warehouse: z.string().trim().min(1).max(160),
});
export const handoverBody = z.object({
  shift: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(400),
});
export const depositBody = z.object({
  account: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});
export const mileageBody = z.object({
  employee: z.string().trim().min(1).max(160),
  distance: z.string().trim().min(1).max(40),
});

export class SuiteBeaconService {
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

  async listReviews(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmReviewRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReview(actor: Actor, workspaceId: string, body: z.infer<typeof reviewBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmReviewRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        period: body.period,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeReview(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Account review', CrmReviewRecord, 'closed');
  }

  async listHolds(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsHoldRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHold(actor: Actor, workspaceId: string, body: z.infer<typeof holdBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsHoldRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async holdCredit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Credit hold', SlsHoldRecord, 'held');
  }

  async listLayaway(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosLayawayRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createLayaway(actor: Actor, workspaceId: string, body: z.infer<typeof layawayBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosLayawayRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async reserveLayaway(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Layaway', PosLayawayRecord, 'reserved');
  }

  async listPickup(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StorePickupRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPickup(actor: Actor, workspaceId: string, body: z.infer<typeof pickupBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StorePickupRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        slot: body.slot,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async readyPickup(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Pickup', StorePickupRecord, 'ready');
  }

  async listPallets(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmPalletRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPallet(actor: Actor, workspaceId: string, body: z.infer<typeof palletBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmPalletRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        pallet: body.pallet,
        warehouse: body.warehouse,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async stagePallet(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Pallet', ScmPalletRecord, 'staged');
  }

  async listHandover(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgHandoverRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHandover(actor: Actor, workspaceId: string, body: z.infer<typeof handoverBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgHandoverRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        shift: body.shift,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async acceptHandover(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Shift handover', MfgHandoverRecord, 'accepted');
  }

  async listDeposits(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinDepositRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDeposit(actor: Actor, workspaceId: string, body: z.infer<typeof depositBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinDepositRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postDeposit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Bank deposit', FinDepositRecord, 'posted');
  }

  async listMileage(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoMileageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMileage(actor: Actor, workspaceId: string, body: z.infer<typeof mileageBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoMileageRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        distance: body.distance,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async approveMileage(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Mileage claim', PeoMileageRecord, 'approved');
  }
}
