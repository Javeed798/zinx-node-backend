import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  FinCloudCostRecord,
  InsDataQualityRecord,
  InsDigitalRiskRecord,
  InsSampleDataRecord,
  PeoSaasInventoryRecord,
  SvcPatchRecord,
  SvcVulnerabilityRecord,
  WrkSslCertificateRecord,
  WrkTestAutomationRecord,
} from '../persistence/suite-bluff.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const testAutomationBody = z.object({
  suite: z.string().trim().min(1).max(160),
  target: z.string().trim().min(1).max(160),
});
export const patchBody = z.object({
  asset: z.string().trim().min(1).max(160),
  patch: z.string().trim().min(1).max(160),
});
export const cloudCostBody = z.object({
  provider: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(80),
});
export const digitalRiskBody = z.object({
  subject: z.string().trim().min(1).max(160),
  score: z.string().trim().min(1).max(80),
});
export const saasInventoryBody = z.object({
  app: z.string().trim().min(1).max(160),
  seats: z.string().trim().min(1).max(80),
});
export const sslCertificateBody = z.object({
  domain: z.string().trim().min(1).max(160),
  expiry: z.string().trim().min(1).max(80),
});
export const vulnerabilityBody = z.object({
  asset: z.string().trim().min(1).max(160),
  finding: z.string().trim().min(1).max(160),
});
export const dataQualityBody = z.object({
  dataset: z.string().trim().min(1).max(160),
  rule: z.string().trim().min(1).max(160),
});
export const sampleDataBody = z.object({
  dataset: z.string().trim().min(1).max(160),
  volume: z.string().trim().min(1).max(80),
});

export class SuiteBluffService {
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

  async listTestAutomation(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkTestAutomationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTestAutomation(actor: Actor, workspaceId: string, body: z.infer<typeof testAutomationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkTestAutomationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        suite: body.suite,
        target: body.target,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async runTestAutomation(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Test automation', WrkTestAutomationRecord, 'ran');
  }

  async listPatches(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcPatchRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPatch(actor: Actor, workspaceId: string, body: z.infer<typeof patchBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcPatchRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        asset: body.asset,
        patch: body.patch,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async applyPatch(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Patch', SvcPatchRecord, 'applied');
  }

  async listCloudCost(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinCloudCostRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCloudCost(actor: Actor, workspaceId: string, body: z.infer<typeof cloudCostBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinCloudCostRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        provider: body.provider,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async reviewCloudCost(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Cloud cost', FinCloudCostRecord, 'reviewed');
  }

  async listDigitalRisk(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsDigitalRiskRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDigitalRisk(actor: Actor, workspaceId: string, body: z.infer<typeof digitalRiskBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsDigitalRiskRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        subject: body.subject,
        score: body.score,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async assessDigitalRisk(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Digital risk', InsDigitalRiskRecord, 'assessed');
  }

  async listSaasInventory(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoSaasInventoryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSaasInventory(actor: Actor, workspaceId: string, body: z.infer<typeof saasInventoryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoSaasInventoryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        app: body.app,
        seats: body.seats,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async catalogSaasInventory(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'SaaS inventory', PeoSaasInventoryRecord, 'cataloged');
  }

  async listSslCertificates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkSslCertificateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSslCertificate(actor: Actor, workspaceId: string, body: z.infer<typeof sslCertificateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkSslCertificateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        domain: body.domain,
        expiry: body.expiry,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueSslCertificate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'SSL certificate', WrkSslCertificateRecord, 'issued');
  }

  async listVulnerabilities(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcVulnerabilityRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createVulnerability(actor: Actor, workspaceId: string, body: z.infer<typeof vulnerabilityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcVulnerabilityRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        asset: body.asset,
        finding: body.finding,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async triageVulnerability(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Vulnerability', SvcVulnerabilityRecord, 'triaged');
  }

  async listDataQuality(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsDataQualityRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDataQuality(actor: Actor, workspaceId: string, body: z.infer<typeof dataQualityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsDataQualityRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        dataset: body.dataset,
        rule: body.rule,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async checkDataQuality(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Data quality', InsDataQualityRecord, 'checked');
  }

  async listSampleData(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsSampleDataRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSampleData(actor: Actor, workspaceId: string, body: z.infer<typeof sampleDataBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsSampleDataRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        dataset: body.dataset,
        volume: body.volume,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async generateSampleData(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Sample data', InsSampleDataRecord, 'generated');
  }
}
