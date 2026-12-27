import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  FinProfitabilityRecord,
  InsEmissionRecord,
  PosGiftReceiptRecord,
  ScmTransportRecord,
  SlsRenewalRecord,
  StoreRecommendationRecord,
  SvcCustomerAssetRecord,
  WrkDependencyRecord,
} from '../persistence/suite-mesa.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const renewalBody = z.object({
  account: z.string().trim().min(1).max(160),
  term: z.string().trim().min(1).max(160),
});
export const customerAssetBody = z.object({
  customer: z.string().trim().min(1).max(160),
  asset: z.string().trim().min(1).max(160),
});
export const transportBody = z.object({
  shipment: z.string().trim().min(1).max(80),
  carrier: z.string().trim().min(1).max(160),
});
export const recommendationBody = z.object({
  product: z.string().trim().min(1).max(160),
  related: z.string().trim().min(1).max(160),
});
export const giftReceiptBody = z.object({
  register: z.string().trim().min(1).max(80),
  receipt: z.string().trim().min(1).max(80),
});
export const profitabilityBody = z.object({
  segment: z.string().trim().min(1).max(160),
  margin: z.string().trim().min(1).max(40),
});
export const dependencyBody = z.object({
  task: z.string().trim().min(1).max(160),
  depends: z.string().trim().min(1).max(160),
});
export const emissionBody = z.object({
  source: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteMesaService {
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

  async listRenewals(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsRenewalRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRenewal(actor: Actor, workspaceId: string, body: z.infer<typeof renewalBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsRenewalRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        term: body.term,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async renewContract(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Contract renewal', SlsRenewalRecord, 'renewed');
  }

  async listCustomerAssets(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcCustomerAssetRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCustomerAsset(actor: Actor, workspaceId: string, body: z.infer<typeof customerAssetBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcCustomerAssetRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        asset: body.asset,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async installCustomerAsset(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer asset', SvcCustomerAssetRecord, 'installed');
  }

  async listTransport(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmTransportRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTransport(actor: Actor, workspaceId: string, body: z.infer<typeof transportBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmTransportRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        shipment: body.shipment,
        carrier: body.carrier,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async dispatchTransport(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Transportation', ScmTransportRecord, 'dispatched');
  }

  async listRecommendations(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreRecommendationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRecommendation(actor: Actor, workspaceId: string, body: z.infer<typeof recommendationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreRecommendationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        related: body.related,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishRecommendation(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Recommendation', StoreRecommendationRecord, 'published');
  }

  async listGiftReceipts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosGiftReceiptRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createGiftReceipt(actor: Actor, workspaceId: string, body: z.infer<typeof giftReceiptBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosGiftReceiptRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        receipt: body.receipt,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueGiftReceipt(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Gift receipt', PosGiftReceiptRecord, 'issued');
  }

  async listProfitability(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinProfitabilityRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createProfitability(actor: Actor, workspaceId: string, body: z.infer<typeof profitabilityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinProfitabilityRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        segment: body.segment,
        margin: body.margin,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postProfitability(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Profitability', FinProfitabilityRecord, 'posted');
  }

  async listDependencies(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkDependencyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDependency(actor: Actor, workspaceId: string, body: z.infer<typeof dependencyBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkDependencyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        task: body.task,
        depends: body.depends,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async linkDependency(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Dependency', WrkDependencyRecord, 'linked');
  }

  async listEmissions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsEmissionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createEmission(actor: Actor, workspaceId: string, body: z.infer<typeof emissionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsEmissionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        source: body.source,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logEmission(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Emission', InsEmissionRecord, 'logged');
  }
}
