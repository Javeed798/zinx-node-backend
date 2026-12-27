import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmDealRoomRecord,
  CrmSignalRecord,
  InsScheduleRecord,
  MfgInstructionRecord,
  PosHoldRecord,
  ScmQuarantineRecord,
  StoreCartRecord,
  SvcTagRecord,
} from '../persistence/suite-scale.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const signalBody = z.object({
  account: z.string().trim().min(1).max(160),
  signal: z.string().trim().min(1).max(400),
});
export const dealRoomBody = z.object({
  name: z.string().trim().min(1).max(160),
  brief: z.string().trim().min(1).max(400),
});
export const tagBody = z.object({
  name: z.string().trim().min(1).max(80),
  note: z.string().max(400).default(''),
});
export const holdBody = z.object({
  code: z.string().trim().min(1).max(40),
  items: z.string().trim().min(1).max(400),
});
export const cartBody = z.object({
  email: z.string().trim().min(3).max(160),
  items: z.string().trim().min(1).max(400),
});
export const quarantineBody = z.object({
  sku: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(400),
});
export const instructionBody = z.object({
  name: z.string().trim().min(1).max(160),
  steps: z.string().trim().min(1).max(4000),
});
export const scheduleBody = z.object({
  name: z.string().trim().min(1).max(160),
  cadence: z.string().trim().min(1).max(160),
});

export class SuiteScaleService {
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

  async listSignals(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmSignalRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSignal(actor: Actor, workspaceId: string, body: z.infer<typeof signalBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmSignalRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        signal: body.signal,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async trackSignal(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Buying signal', CrmSignalRecord, 'tracked');
  }

  async listDealRooms(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDealRoomRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDealRoom(actor: Actor, workspaceId: string, body: z.infer<typeof dealRoomBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmDealRoomRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        brief: body.brief,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async openDealRoom(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Deal room', CrmDealRoomRecord, 'open');
  }

  async listTags(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcTagRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTag(actor: Actor, workspaceId: string, body: z.infer<typeof tagBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcTagRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateTag(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Ticket tag', SvcTagRecord, 'live');
  }

  async listHolds(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosHoldRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHold(actor: Actor, workspaceId: string, body: z.infer<typeof holdBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosHoldRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        code: body.code,
        items: body.items,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async parkHold(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Parked sale', PosHoldRecord, 'parked');
  }

  async listCarts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreCartRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCart(actor: Actor, workspaceId: string, body: z.infer<typeof cartBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreCartRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        email: body.email,
        items: body.items,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async followCart(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Abandoned cart', StoreCartRecord, 'followed');
  }

  async listQuarantine(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmQuarantineRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createQuarantine(actor: Actor, workspaceId: string, body: z.infer<typeof quarantineBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmQuarantineRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        sku: body.sku,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async holdQuarantine(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Quarantine', ScmQuarantineRecord, 'held');
  }

  async listInstructions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgInstructionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createInstruction(actor: Actor, workspaceId: string, body: z.infer<typeof instructionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgInstructionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        steps: body.steps,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishInstruction(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Work instruction', MfgInstructionRecord, 'live');
  }

  async listSchedules(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsScheduleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSchedule(actor: Actor, workspaceId: string, body: z.infer<typeof scheduleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsScheduleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        cadence: body.cadence,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateSchedule(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Scheduled report', InsScheduleRecord, 'live');
  }
}
