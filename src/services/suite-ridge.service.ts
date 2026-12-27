import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmVisitRecord,
  InsTargetRecord,
  PosAuditRecord,
  ScmDockRecord,
  SlsPackingRecord,
  StorePreorderRecord,
  SvcPartRecord,
  WrkStandupRecord,
} from '../persistence/suite-ridge.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const visitBody = z.object({
  account: z.string().trim().min(1).max(160),
  purpose: z.string().trim().min(1).max(200),
});
export const packingBody = z.object({
  document: z.string().trim().min(1).max(80),
  customer: z.string().trim().min(1).max(160),
});
export const partBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  part: z.string().trim().min(1).max(160),
});
export const auditBody = z.object({
  register: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(200),
});
export const preorderBody = z.object({
  customer: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(160),
});
export const dockBody = z.object({
  dock: z.string().trim().min(1).max(80),
  window: z.string().trim().min(1).max(80),
});
export const standupBody = z.object({
  team: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(400),
});
export const targetBody = z.object({
  metric: z.string().trim().min(1).max(160),
  target: z.string().trim().min(1).max(80),
});

export class SuiteRidgeService {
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

  async listVisits(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmVisitRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createVisit(actor: Actor, workspaceId: string, body: z.infer<typeof visitBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmVisitRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        purpose: body.purpose,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async completeVisit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer visit', CrmVisitRecord, 'completed');
  }

  async listPacking(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsPackingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPacking(actor: Actor, workspaceId: string, body: z.infer<typeof packingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsPackingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        document: body.document,
        customer: body.customer,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async packSlip(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Packing slip', SlsPackingRecord, 'packed');
  }

  async listParts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcPartRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPart(actor: Actor, workspaceId: string, body: z.infer<typeof partBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcPartRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        part: body.part,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issuePart(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Spare part', SvcPartRecord, 'issued');
  }

  async listAudits(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosAuditRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAudit(actor: Actor, workspaceId: string, body: z.infer<typeof auditBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosAuditRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeAudit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till audit', PosAuditRecord, 'closed');
  }

  async listPreorders(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StorePreorderRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPreorder(actor: Actor, workspaceId: string, body: z.infer<typeof preorderBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StorePreorderRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async confirmPreorder(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Preorder', StorePreorderRecord, 'confirmed');
  }

  async listDocks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmDockRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDock(actor: Actor, workspaceId: string, body: z.infer<typeof dockBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmDockRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        dock: body.dock,
        window: body.window,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async bookDock(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Dock slot', ScmDockRecord, 'booked');
  }

  async listStandups(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkStandupRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createStandup(actor: Actor, workspaceId: string, body: z.infer<typeof standupBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkStandupRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        team: body.team,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postStandup(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Standup', WrkStandupRecord, 'posted');
  }

  async listTargets(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsTargetRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTarget(actor: Actor, workspaceId: string, body: z.infer<typeof targetBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsTargetRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        metric: body.metric,
        target: body.target,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async liveTarget(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'KPI target', InsTargetRecord, 'live');
  }
}
