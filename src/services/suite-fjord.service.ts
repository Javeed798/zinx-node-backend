import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmDemoRecord,
  InsWatchlistRecord,
  PeoPremiumRecord,
  PosRaincheckRecord,
  SlsExceptionRecord,
  StoreGuideRecord,
  SvcBreachRecord,
  WrkBlockerRecord,
} from '../persistence/suite-fjord.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const demoBody = z.object({
  account: z.string().trim().min(1).max(160),
  topic: z.string().trim().min(1).max(200),
});
export const exceptionBody = z.object({
  delivery: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});
export const breachBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  sla: z.string().trim().min(1).max(160),
});
export const raincheckBody = z.object({
  register: z.string().trim().min(1).max(80),
  item: z.string().trim().min(1).max(160),
});
export const guideBody = z.object({
  product: z.string().trim().min(1).max(160),
  chart: z.string().trim().min(1).max(200),
});
export const premiumBody = z.object({
  employee: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});
export const blockerBody = z.object({
  item: z.string().trim().min(1).max(160),
  blocker: z.string().trim().min(1).max(200),
});
export const watchlistBody = z.object({
  name: z.string().trim().min(1).max(160),
  metric: z.string().trim().min(1).max(160),
});

export class SuiteFjordService {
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

  async listDemos(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDemoRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDemo(actor: Actor, workspaceId: string, body: z.infer<typeof demoBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmDemoRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        topic: body.topic,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async scheduleDemo(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Demo request', CrmDemoRecord, 'scheduled');
  }

  async listExceptions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsExceptionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createException(actor: Actor, workspaceId: string, body: z.infer<typeof exceptionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsExceptionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        delivery: body.delivery,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logException(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Delivery exception', SlsExceptionRecord, 'logged');
  }

  async listBreaches(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcBreachRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBreach(actor: Actor, workspaceId: string, body: z.infer<typeof breachBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcBreachRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        sla: body.sla,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async raiseBreach(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'SLA breach', SvcBreachRecord, 'raised');
  }

  async listRainchecks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosRaincheckRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRaincheck(actor: Actor, workspaceId: string, body: z.infer<typeof raincheckBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosRaincheckRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueRaincheck(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Rain check', PosRaincheckRecord, 'issued');
  }

  async listGuides(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreGuideRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createGuide(actor: Actor, workspaceId: string, body: z.infer<typeof guideBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreGuideRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        chart: body.chart,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishGuide(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Size guide', StoreGuideRecord, 'published');
  }

  async listPremiums(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoPremiumRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPremium(actor: Actor, workspaceId: string, body: z.infer<typeof premiumBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoPremiumRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async approvePremium(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Shift premium', PeoPremiumRecord, 'approved');
  }

  async listBlockers(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkBlockerRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBlocker(actor: Actor, workspaceId: string, body: z.infer<typeof blockerBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkBlockerRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        item: body.item,
        blocker: body.blocker,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async raiseBlocker(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Work blocker', WrkBlockerRecord, 'raised');
  }

  async listWatchlists(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsWatchlistRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWatchlist(actor: Actor, workspaceId: string, body: z.infer<typeof watchlistBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsWatchlistRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        metric: body.metric,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async watchWatchlist(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Watchlist', InsWatchlistRecord, 'watched');
  }
}
