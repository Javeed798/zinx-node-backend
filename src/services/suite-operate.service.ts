import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmDiscountRecord,
  CrmNpsRecord,
  CrmPackageRecord,
  CrmPriceBookRecord,
  CrmTemplateRecord,
  CrmTerritoryRecord,
  CrmUpsellRecord,
  InsFunnelRecord,
  PeoBackgroundCheckRecord,
} from '../persistence/suite-operate.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const priceBookBody = z.object({
  name: z.string().trim().min(1).max(160),
  currency: z.string().trim().min(3).max(8).default('INR'),
});
export const packageBody = z.object({
  name: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const discountBody = z.object({
  name: z.string().trim().min(1).max(160),
  percent: z.number().int().min(0).max(100).default(0),
});
export const templateBody = z.object({
  name: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(200),
  body: z.string().max(8000).default(''),
});
export const territoryBody = z.object({
  name: z.string().trim().min(1).max(160),
  region: z.string().trim().min(1).max(160),
  owner: z.string().trim().min(1).max(160),
});
export const upsellBody = z.object({
  account: z.string().trim().min(1).max(160),
  offer: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const npsBody = z.object({
  account: z.string().trim().min(1).max(160),
  score: z.number().int().min(0).max(10).default(0),
  comment: z.string().max(2000).default(''),
});
export const checkBody = z.object({
  candidate: z.string().trim().min(1).max(160),
  kind: z.enum(['identity', 'employment', 'education']).default('identity'),
});
export const funnelBody = z.object({
  name: z.string().trim().min(1).max(160),
  stages: z.string().trim().min(1).max(500),
  conversion: z.number().int().min(0).max(100).default(0),
});

export class SuiteOperateService {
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

  async listPriceBooks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmPriceBookRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPriceBook(actor: Actor, workspaceId: string, body: z.infer<typeof priceBookBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmPriceBookRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        currency: body.currency,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activatePriceBook(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Price book', CrmPriceBookRecord, 'live');
  }

  async listPackages(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmPackageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPackage(actor: Actor, workspaceId: string, body: z.infer<typeof packageBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmPackageRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishPackage(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Package', CrmPackageRecord, 'published');
  }

  async listDiscounts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDiscountRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDiscount(actor: Actor, workspaceId: string, body: z.infer<typeof discountBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmDiscountRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        percent: body.percent,
        status: 'active',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async endDiscount(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Discount', CrmDiscountRecord, 'ended');
  }

  async listTemplates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmTemplateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTemplate(actor: Actor, workspaceId: string, body: z.infer<typeof templateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmTemplateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        subject: body.subject,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async readyTemplate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Template', CrmTemplateRecord, 'ready');
  }

  async listTerritories(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmTerritoryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTerritory(actor: Actor, workspaceId: string, body: z.infer<typeof territoryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmTerritoryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        region: body.region,
        owner: body.owner,
        status: 'active',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async archiveTerritory(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Territory', CrmTerritoryRecord, 'archived');
  }

  async listUpsells(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmUpsellRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createUpsell(actor: Actor, workspaceId: string, body: z.infer<typeof upsellBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmUpsellRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        offer: body.offer,
        amount: body.amount,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async winUpsell(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Upsell', CrmUpsellRecord, 'won');
  }

  async listNps(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmNpsRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createNps(actor: Actor, workspaceId: string, body: z.infer<typeof npsBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmNpsRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        score: body.score,
        comment: body.comment,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeNps(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Feedback', CrmNpsRecord, 'closed');
  }

  async listChecks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoBackgroundCheckRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCheck(actor: Actor, workspaceId: string, body: z.infer<typeof checkBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoBackgroundCheckRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        candidate: body.candidate,
        kind: body.kind,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async clearCheck(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Background check', PeoBackgroundCheckRecord, 'cleared');
  }

  async listFunnels(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsFunnelRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createFunnel(actor: Actor, workspaceId: string, body: z.infer<typeof funnelBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsFunnelRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        stages: body.stages,
        conversion: body.conversion,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeFunnel(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Funnel', InsFunnelRecord, 'closed');
  }
}
