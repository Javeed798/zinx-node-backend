import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  InsAppAnalyticsRecord,
  PeoAccessReviewRecord,
  SvcBrowserControlRecord,
  SvcDeviceHealthRecord,
  SvcItAlertRecord,
  SvcMdmRecord,
  SvcObservabilityRecord,
  SvcSiemEventRecord,
  WrkAdminLookupRecord,
} from '../persistence/suite-cliff.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const mdmBody = z.object({
  device: z.string().trim().min(1).max(160),
  policy: z.string().trim().min(1).max(160),
});
export const browserControlBody = z.object({
  profile: z.string().trim().min(1).max(160),
  rule: z.string().trim().min(1).max(160),
});
export const siemEventBody = z.object({
  source: z.string().trim().min(1).max(160),
  event: z.string().trim().min(1).max(160),
});
export const deviceHealthBody = z.object({
  device: z.string().trim().min(1).max(160),
  score: z.string().trim().min(1).max(80),
});
export const itAlertBody = z.object({
  source: z.string().trim().min(1).max(160),
  alert: z.string().trim().min(1).max(160),
});
export const observabilityBody = z.object({
  target: z.string().trim().min(1).max(160),
  metric: z.string().trim().min(1).max(160),
});
export const adminLookupBody = z.object({
  lookup: z.string().trim().min(1).max(160),
  resource: z.string().trim().min(1).max(160),
});
export const accessReviewBody = z.object({
  person: z.string().trim().min(1).max(160),
  entitlement: z.string().trim().min(1).max(160),
});
export const appAnalyticsBody = z.object({
  app: z.string().trim().min(1).max(160),
  event: z.string().trim().min(1).max(160),
});

export class SuiteCliffService {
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

  async listMdm(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcMdmRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMdm(actor: Actor, workspaceId: string, body: z.infer<typeof mdmBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcMdmRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        device: body.device,
        policy: body.policy,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async enrollMdm(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Mobile device', SvcMdmRecord, 'enrolled');
  }

  async listBrowserControls(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcBrowserControlRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBrowserControl(actor: Actor, workspaceId: string, body: z.infer<typeof browserControlBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcBrowserControlRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        profile: body.profile,
        rule: body.rule,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async enforceBrowserControl(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Browser control', SvcBrowserControlRecord, 'enforced');
  }

  async listSiemEvents(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcSiemEventRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSiemEvent(actor: Actor, workspaceId: string, body: z.infer<typeof siemEventBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcSiemEventRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        source: body.source,
        event: body.event,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async investigateSiemEvent(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'SIEM event', SvcSiemEventRecord, 'investigated');
  }

  async listDeviceHealth(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcDeviceHealthRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDeviceHealth(actor: Actor, workspaceId: string, body: z.infer<typeof deviceHealthBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcDeviceHealthRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        device: body.device,
        score: body.score,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async reviewDeviceHealth(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Device health', SvcDeviceHealthRecord, 'reviewed');
  }

  async listItAlerts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcItAlertRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createItAlert(actor: Actor, workspaceId: string, body: z.infer<typeof itAlertBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcItAlertRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        source: body.source,
        alert: body.alert,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async acknowledgeItAlert(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'IT alert', SvcItAlertRecord, 'acknowledged');
  }

  async listObservability(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcObservabilityRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createObservability(actor: Actor, workspaceId: string, body: z.infer<typeof observabilityBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcObservabilityRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        target: body.target,
        metric: body.metric,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async monitorObservability(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Observability', SvcObservabilityRecord, 'monitored');
  }

  async listAdminLookups(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkAdminLookupRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAdminLookup(actor: Actor, workspaceId: string, body: z.infer<typeof adminLookupBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkAdminLookupRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        lookup: body.lookup,
        resource: body.resource,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async resolveAdminLookup(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Admin lookup', WrkAdminLookupRecord, 'resolved');
  }

  async listAccessReviews(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoAccessReviewRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAccessReview(actor: Actor, workspaceId: string, body: z.infer<typeof accessReviewBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoAccessReviewRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        person: body.person,
        entitlement: body.entitlement,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async reviewAccessReview(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Access review', PeoAccessReviewRecord, 'reviewed');
  }

  async listAppAnalytics(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsAppAnalyticsRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAppAnalytics(actor: Actor, workspaceId: string, body: z.infer<typeof appAnalyticsBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsAppAnalyticsRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        app: body.app,
        event: body.event,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async trackAppAnalytics(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'App analytics', InsAppAnalyticsRecord, 'tracked');
  }
}
