import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmWinLossRecord,
  FinReplenishmentRecord,
  InsCommentRecord,
  MfgReworkRecord,
  PosReturnRecord,
  StoreBundleRecord,
  SvcAppointmentRecord,
  WrkDecisionRecord,
} from '../persistence/suite-relay.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const winLossBody = z.object({
  deal: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(240),
});
export const posReturnBody = z.object({
  receipt: z.string().trim().min(1).max(80),
  item: z.string().trim().min(1).max(160),
});
export const bundleBody = z.object({
  name: z.string().trim().min(1).max(160),
  items: z.string().trim().min(1).max(400),
});
export const appointmentBody = z.object({
  customer: z.string().trim().min(1).max(160),
  slot: z.string().trim().min(1).max(160),
});
export const reworkBody = z.object({
  workOrder: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(400),
});
export const commentBody = z.object({
  report: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(400),
});
export const decisionBody = z.object({
  title: z.string().trim().min(1).max(160),
  outcome: z.string().trim().min(1).max(400),
});
export const replenishmentBody = z.object({
  floatName: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteRelayService {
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

  async listWinLoss(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmWinLossRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWinLoss(actor: Actor, workspaceId: string, body: z.infer<typeof winLossBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmWinLossRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        deal: body.deal,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateWinLoss(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Win/loss reason', CrmWinLossRecord, 'live');
  }

  async listReturns(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosReturnRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReturn(actor: Actor, workspaceId: string, body: z.infer<typeof posReturnBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosReturnRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        receipt: body.receipt,
        item: body.item,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async refundReturn(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till return', PosReturnRecord, 'refunded');
  }

  async listBundles(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreBundleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createBundle(actor: Actor, workspaceId: string, body: z.infer<typeof bundleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreBundleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        items: body.items,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishBundle(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Bundle', StoreBundleRecord, 'live');
  }

  async listAppointments(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcAppointmentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAppointment(actor: Actor, workspaceId: string, body: z.infer<typeof appointmentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcAppointmentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        slot: body.slot,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async bookAppointment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Appointment', SvcAppointmentRecord, 'booked');
  }

  async listRework(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgReworkRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRework(actor: Actor, workspaceId: string, body: z.infer<typeof reworkBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgReworkRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        workOrder: body.workOrder,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async releaseRework(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Rework order', MfgReworkRecord, 'released');
  }

  async listComments(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsCommentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createComment(actor: Actor, workspaceId: string, body: z.infer<typeof commentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsCommentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        report: body.report,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postComment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Report comment', InsCommentRecord, 'posted');
  }

  async listDecisions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkDecisionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDecision(actor: Actor, workspaceId: string, body: z.infer<typeof decisionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkDecisionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        title: body.title,
        outcome: body.outcome,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logDecision(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Decision', WrkDecisionRecord, 'logged');
  }

  async listReplenishments(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinReplenishmentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createReplenishment(actor: Actor, workspaceId: string, body: z.infer<typeof replenishmentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinReplenishmentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        floatName: body.floatName,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postReplenishment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Replenishment', FinReplenishmentRecord, 'posted');
  }
}
