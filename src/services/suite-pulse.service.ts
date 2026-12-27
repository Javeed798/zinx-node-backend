import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmAffiliateRecord,
  FinPettyCashRecord,
  PeoAvailabilityRecord,
  PosTipRecord,
  StoreShippingRuleRecord,
  StoreWishlistRecord,
  SvcHandoffRecord,
  WrkPollRecord,
} from '../persistence/suite-pulse.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const affiliateBody = z.object({
  name: z.string().trim().min(1).max(160),
  code: z.string().trim().min(1).max(80),
});
export const handoffBody = z.object({
  ticket: z.string().trim().min(1).max(160),
  dest: z.string().trim().min(1).max(160),
});
export const tipBody = z.object({
  receipt: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(40),
});
export const wishlistBody = z.object({
  email: z.string().trim().min(3).max(160),
  items: z.string().trim().min(1).max(400),
});
export const shippingRuleBody = z.object({
  name: z.string().trim().min(1).max(160),
  rule: z.string().trim().min(1).max(400),
});
export const pettyCashBody = z.object({
  name: z.string().trim().min(1).max(160),
  floatAmount: z.string().trim().min(1).max(40),
});
export const pollBody = z.object({
  question: z.string().trim().min(1).max(240),
  options: z.string().trim().min(1).max(400),
});
export const availabilityBody = z.object({
  employee: z.string().trim().min(1).max(160),
  timeWindow: z.string().trim().min(1).max(160),
});

export class SuitePulseService {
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

  async listAffiliates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAffiliateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAffiliate(actor: Actor, workspaceId: string, body: z.infer<typeof affiliateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAffiliateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        code: body.code,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateAffiliate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Affiliate', CrmAffiliateRecord, 'live');
  }

  async listHandoffs(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcHandoffRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHandoff(actor: Actor, workspaceId: string, body: z.infer<typeof handoffBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcHandoffRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        dest: body.dest,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async handHandoff(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Handoff', SvcHandoffRecord, 'handed');
  }

  async listTips(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosTipRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTip(actor: Actor, workspaceId: string, body: z.infer<typeof tipBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosTipRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        receipt: body.receipt,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async recordTip(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Tip', PosTipRecord, 'recorded');
  }

  async listWishlists(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreWishlistRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWishlist(actor: Actor, workspaceId: string, body: z.infer<typeof wishlistBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreWishlistRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        email: body.email,
        items: body.items,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async keepWishlist(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Wishlist', StoreWishlistRecord, 'kept');
  }

  async listShippingRules(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreShippingRuleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createShippingRule(actor: Actor, workspaceId: string, body: z.infer<typeof shippingRuleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreShippingRuleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        rule: body.rule,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateShippingRule(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Shipping rule', StoreShippingRuleRecord, 'live');
  }

  async listPettyCash(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinPettyCashRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPettyCash(actor: Actor, workspaceId: string, body: z.infer<typeof pettyCashBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinPettyCashRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        floatAmount: body.floatAmount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async openPettyCash(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Petty cash', FinPettyCashRecord, 'open');
  }

  async listPolls(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkPollRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPoll(actor: Actor, workspaceId: string, body: z.infer<typeof pollBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkPollRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        question: body.question,
        options: body.options,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async openPoll(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Poll', WrkPollRecord, 'open');
  }

  async listAvailability(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoAvailabilityRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAvailability(actor: Actor, workspaceId: string, body: z.infer<typeof availabilityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoAvailabilityRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        timeWindow: body.timeWindow,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishAvailability(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Availability', PeoAvailabilityRecord, 'live');
  }
}
