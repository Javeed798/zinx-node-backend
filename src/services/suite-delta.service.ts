import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmWinBackRecord,
  FinAdvanceRecord,
  MfgCalibrationRecord,
  PosFloatRecord,
  ScmPutawayExceptionRecord,
  SlsPickupRecord,
  StoreWaitlistRecord,
  SvcAfterHoursRecord,
} from '../persistence/suite-delta.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const winBackBody = z.object({
  account: z.string().trim().min(1).max(160),
  offer: z.string().trim().min(1).max(200),
});
export const pickupBody = z.object({
  order: z.string().trim().min(1).max(80),
  slot: z.string().trim().min(1).max(160),
});
export const afterHoursBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  note: z.string().trim().min(1).max(200),
});
export const floatBody = z.object({
  register: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(40),
});
export const waitlistBody = z.object({
  product: z.string().trim().min(1).max(160),
  customer: z.string().trim().min(1).max(160),
});
export const putawayExceptionBody = z.object({
  bin: z.string().trim().min(1).max(80),
  issue: z.string().trim().min(1).max(200),
});
export const calibrationBody = z.object({
  tool: z.string().trim().min(1).max(160),
  due: z.string().trim().min(1).max(80),
});
export const advanceBody = z.object({
  vendor: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteDeltaService {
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

  async listWinBacks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmWinBackRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWinBack(actor: Actor, workspaceId: string, body: z.infer<typeof winBackBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmWinBackRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        offer: body.offer,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async offerWinBack(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Win-back', CrmWinBackRecord, 'offered');
  }

  async listPickups(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: (await tx.em.find(SlsPickupRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } })).map((row) => ({
        ...row,
        order: row.orderRef,
      })),
    }));
  }

  async createPickup(actor: Actor, workspaceId: string, body: z.infer<typeof pickupBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsPickupRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        orderRef: body.order,
        slot: body.slot,
        status: 'draft',
      });
      await tx.em.save(row);
      return { ...row, order: row.orderRef };
    });
  }

  async schedulePickup(_actor: Actor, workspaceId: string, id: string) {
    const row = await this.setStatus(workspaceId, id, 'Customer pickup', SlsPickupRecord, 'scheduled');
    return { ...row, order: row.orderRef };
  }

  async listAfterHours(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcAfterHoursRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAfterHours(actor: Actor, workspaceId: string, body: z.infer<typeof afterHoursBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcAfterHoursRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logAfterHours(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'After-hours note', SvcAfterHoursRecord, 'logged');
  }

  async listFloats(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosFloatRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createFloat(actor: Actor, workspaceId: string, body: z.infer<typeof floatBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosFloatRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async requestFloat(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Float request', PosFloatRecord, 'requested');
  }

  async listWaitlists(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreWaitlistRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createWaitlist(actor: Actor, workspaceId: string, body: z.infer<typeof waitlistBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreWaitlistRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        customer: body.customer,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async waitlistItem(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Waitlist', StoreWaitlistRecord, 'waitlisted');
  }

  async listPutawayExceptions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmPutawayExceptionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPutawayException(actor: Actor, workspaceId: string, body: z.infer<typeof putawayExceptionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmPutawayExceptionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        bin: body.bin,
        issue: body.issue,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logPutawayException(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Putaway exception', ScmPutawayExceptionRecord, 'logged');
  }

  async listCalibration(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgCalibrationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCalibration(actor: Actor, workspaceId: string, body: z.infer<typeof calibrationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgCalibrationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        tool: body.tool,
        due: body.due,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async calibrateTool(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Tool calibration', MfgCalibrationRecord, 'calibrated');
  }

  async listAdvances(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinAdvanceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAdvance(actor: Actor, workspaceId: string, body: z.infer<typeof advanceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinAdvanceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        vendor: body.vendor,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async payAdvance(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Vendor advance', FinAdvanceRecord, 'paid');
  }
}
