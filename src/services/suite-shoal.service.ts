import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCarePlanRecord,
  InsEmbeddedRecord,
  MfgIotRecord,
  PeoPhishingRecord,
  PeoPrivilegedAccessRecord,
  ScmPartnerFulfillmentRecord,
  ScmVanStockRecord,
  ShpMarketplaceRecord,
  WrkBackupRecord,
} from '../persistence/suite-shoal.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const iotBody = z.object({
  asset: z.string().trim().min(1).max(160),
  reading: z.string().trim().min(1).max(160),
});
export const embeddedBody = z.object({
  board: z.string().trim().min(1).max(160),
  source: z.string().trim().min(1).max(160),
});
export const carePlanBody = z.object({
  patient: z.string().trim().min(1).max(160),
  plan: z.string().trim().min(1).max(160),
});
export const vanStockBody = z.object({
  van: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(160),
});
export const partnerFulfillmentBody = z.object({
  partner: z.string().trim().min(1).max(160),
  orderRef: z.string().trim().min(1).max(160),
});
export const marketplaceBody = z.object({
  channel: z.string().trim().min(1).max(160),
  listing: z.string().trim().min(1).max(160),
});
export const privilegedAccessBody = z.object({
  person: z.string().trim().min(1).max(160),
  privilege: z.string().trim().min(1).max(160),
});
export const phishingBody = z.object({
  campaign: z.string().trim().min(1).max(160),
  audience: z.string().trim().min(1).max(160),
});
export const backupBody = z.object({
  dataset: z.string().trim().min(1).max(160),
  target: z.string().trim().min(1).max(160),
});

export class SuiteShoalService {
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

  async listIot(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgIotRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createIot(actor: Actor, workspaceId: string, body: z.infer<typeof iotBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgIotRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        asset: body.asset,
        reading: body.reading,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async connectIot(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'IoT asset', MfgIotRecord, 'connected');
  }

  async listEmbedded(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsEmbeddedRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createEmbedded(actor: Actor, workspaceId: string, body: z.infer<typeof embeddedBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsEmbeddedRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        board: body.board,
        source: body.source,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async embedBoard(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Embedded board', InsEmbeddedRecord, 'embedded');
  }

  async listCarePlans(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCarePlanRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCarePlan(actor: Actor, workspaceId: string, body: z.infer<typeof carePlanBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCarePlanRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        patient: body.patient,
        plan: body.plan,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateCarePlan(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Care plan', CrmCarePlanRecord, 'activated');
  }

  async listVanStock(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmVanStockRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createVanStock(actor: Actor, workspaceId: string, body: z.infer<typeof vanStockBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmVanStockRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        van: body.van,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async stockVan(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Van stock', ScmVanStockRecord, 'stocked');
  }

  async listPartnerFulfillment(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmPartnerFulfillmentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPartnerFulfillment(actor: Actor, workspaceId: string, body: z.infer<typeof partnerFulfillmentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmPartnerFulfillmentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        partner: body.partner,
        orderRef: body.orderRef,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async handOffPartnerFulfillment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Partner fulfillment', ScmPartnerFulfillmentRecord, 'handed');
  }

  async listMarketplace(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ShpMarketplaceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMarketplace(actor: Actor, workspaceId: string, body: z.infer<typeof marketplaceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ShpMarketplaceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        channel: body.channel,
        listing: body.listing,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listMarketplaceItem(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Marketplace listing', ShpMarketplaceRecord, 'listed');
  }

  async listPrivilegedAccess(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoPrivilegedAccessRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPrivilegedAccess(actor: Actor, workspaceId: string, body: z.infer<typeof privilegedAccessBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoPrivilegedAccessRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        person: body.person,
        privilege: body.privilege,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async grantPrivilegedAccess(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Privileged access', PeoPrivilegedAccessRecord, 'granted');
  }

  async listPhishing(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoPhishingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPhishing(actor: Actor, workspaceId: string, body: z.infer<typeof phishingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoPhishingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        campaign: body.campaign,
        audience: body.audience,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async recordPhishing(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Phishing simulation', PeoPhishingRecord, 'recorded');
  }

  async listBackups(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkBackupRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBackup(actor: Actor, workspaceId: string, body: z.infer<typeof backupBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkBackupRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        dataset: body.dataset,
        target: body.target,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async restoreBackup(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Backup', WrkBackupRecord, 'restored');
  }
}
