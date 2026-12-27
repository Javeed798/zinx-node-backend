import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmAccountPlanRecord,
  CrmCompetitorRecord,
  InsSnapshotRecord,
  PeoShiftBidRecord,
  PosGiftCardRecord,
  ScmLotRecord,
  StoreReviewRecord,
  SvcEscalationRecord,
} from '../persistence/suite-extend.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const competitorBody = z.object({
  name: z.string().trim().min(1).max(160),
  notes: z.string().max(4000).default(''),
});
export const accountPlanBody = z.object({
  account: z.string().trim().min(1).max(160),
  objective: z.string().trim().min(1).max(400),
});
export const escalationBody = z.object({
  name: z.string().trim().min(1).max(160),
  rule: z.string().trim().min(1).max(400),
});
export const giftCardBody = z.object({
  code: z.string().trim().min(1).max(40),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const reviewBody = z.object({
  product: z.string().trim().min(1).max(160),
  rating: z.number().int().min(1).max(5).default(5),
  body: z.string().max(4000).default(''),
});
export const lotBody = z.object({
  sku: z.string().trim().min(1).max(80),
  lot: z.string().trim().min(1).max(80),
  qty: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const bidBody = z.object({
  employee: z.string().trim().min(1).max(160),
  shift: z.string().trim().min(1).max(160),
});
export const snapshotBody = z.object({
  name: z.string().trim().min(1).max(160),
  metric: z.string().trim().min(1).max(160),
});

export class SuiteExtendService {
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

  async listCompetitors(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCompetitorRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCompetitor(actor: Actor, workspaceId: string, body: z.infer<typeof competitorBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCompetitorRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        notes: body.notes,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async trackCompetitor(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Competitor', CrmCompetitorRecord, 'tracked');
  }

  async listAccountPlans(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAccountPlanRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAccountPlan(actor: Actor, workspaceId: string, body: z.infer<typeof accountPlanBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAccountPlanRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        objective: body.objective,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateAccountPlan(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Account plan', CrmAccountPlanRecord, 'active');
  }

  async listEscalations(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcEscalationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createEscalation(actor: Actor, workspaceId: string, body: z.infer<typeof escalationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcEscalationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        rule: body.rule,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateEscalation(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Escalation', SvcEscalationRecord, 'live');
  }

  async listGiftCards(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosGiftCardRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createGiftCard(actor: Actor, workspaceId: string, body: z.infer<typeof giftCardBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosGiftCardRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        code: body.code,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueGiftCard(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Gift card', PosGiftCardRecord, 'issued');
  }

  async listReviews(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreReviewRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReview(actor: Actor, workspaceId: string, body: z.infer<typeof reviewBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreReviewRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        rating: body.rating,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishReview(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Review', StoreReviewRecord, 'published');
  }

  async listLots(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmLotRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createLot(actor: Actor, workspaceId: string, body: z.infer<typeof lotBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmLotRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        sku: body.sku,
        lot: body.lot,
        qty: body.qty,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async releaseLot(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Lot', ScmLotRecord, 'released');
  }

  async listBids(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoShiftBidRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBid(actor: Actor, workspaceId: string, body: z.infer<typeof bidBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoShiftBidRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        shift: body.shift,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async awardBid(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Shift bid', PeoShiftBidRecord, 'awarded');
  }

  async listSnapshots(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsSnapshotRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSnapshot(actor: Actor, workspaceId: string, body: z.infer<typeof snapshotBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsSnapshotRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        metric: body.metric,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishSnapshot(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Snapshot', InsSnapshotRecord, 'published');
  }
}
