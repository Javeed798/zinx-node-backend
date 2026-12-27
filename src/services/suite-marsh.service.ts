import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmQbrRecord,
  InsAnnotationRecord,
  PeoUniformRecord,
  PosCashCountRecord,
  SlsLoadingRecord,
  StoreLookbookRecord,
  SvcSpareRequestRecord,
  WrkParkingRecord,
} from '../persistence/suite-marsh.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const qbrBody = z.object({
  account: z.string().trim().min(1).max(160),
  notes: z.string().trim().min(1).max(200),
});
export const loadingBody = z.object({
  order: z.string().trim().min(1).max(80),
  dock: z.string().trim().min(1).max(160),
});
export const spareRequestBody = z.object({
  part: z.string().trim().min(1).max(160),
  qty: z.string().trim().min(1).max(40),
});
export const cashCountBody = z.object({
  register: z.string().trim().min(1).max(80),
  counted: z.string().trim().min(1).max(40),
});
export const lookbookBody = z.object({
  name: z.string().trim().min(1).max(160),
  collection: z.string().trim().min(1).max(200),
});
export const uniformBody = z.object({
  employee: z.string().trim().min(1).max(160),
  size: z.string().trim().min(1).max(40),
});
export const parkingBody = z.object({
  item: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(200),
});
export const annotationBody = z.object({
  report: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(200),
});

export class SuiteMarshService {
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

  async listQbrs(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmQbrRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createQbr(actor: Actor, workspaceId: string, body: z.infer<typeof qbrBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmQbrRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        notes: body.notes,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async holdQbr(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Quarterly business review', CrmQbrRecord, 'held');
  }

  async listLoading(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: (await tx.em.find(SlsLoadingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } })).map((row) => ({
        ...row,
        order: row.orderRef,
      })),
    }));
  }

  async createLoading(actor: Actor, workspaceId: string, body: z.infer<typeof loadingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsLoadingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        orderRef: body.order,
        dock: body.dock,
        status: 'draft',
      });
      await tx.em.save(row);
      return { ...row, order: row.orderRef };
    });
  }

  async issueLoading(_actor: Actor, workspaceId: string, id: string) {
    const row = await this.setStatus(workspaceId, id, 'Loading slip', SlsLoadingRecord, 'issued');
    return { ...row, order: row.orderRef };
  }

  async listSpareRequests(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcSpareRequestRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSpareRequest(actor: Actor, workspaceId: string, body: z.infer<typeof spareRequestBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcSpareRequestRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        part: body.part,
        qty: body.qty,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async requestSpare(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Spare request', SvcSpareRequestRecord, 'requested');
  }

  async listCashCounts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosCashCountRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCashCount(actor: Actor, workspaceId: string, body: z.infer<typeof cashCountBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosCashCountRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        counted: body.counted,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async countCash(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Cash count', PosCashCountRecord, 'counted');
  }

  async listLookbooks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreLookbookRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createLookbook(actor: Actor, workspaceId: string, body: z.infer<typeof lookbookBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreLookbookRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        collection: body.collection,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishLookbook(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Lookbook', StoreLookbookRecord, 'published');
  }

  async listUniforms(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoUniformRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createUniform(actor: Actor, workspaceId: string, body: z.infer<typeof uniformBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoUniformRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        employee: body.employee,
        size: body.size,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueUniform(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Uniform', PeoUniformRecord, 'issued');
  }

  async listParking(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkParkingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createParking(actor: Actor, workspaceId: string, body: z.infer<typeof parkingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkParkingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        item: body.item,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async parkItem(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Parking lot', WrkParkingRecord, 'parked');
  }

  async listAnnotations(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsAnnotationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAnnotation(actor: Actor, workspaceId: string, body: z.infer<typeof annotationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsAnnotationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        report: body.report,
        note: body.note,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postAnnotation(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Annotation', InsAnnotationRecord, 'posted');
  }
}
