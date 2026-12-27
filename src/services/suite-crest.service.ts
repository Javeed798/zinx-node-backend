import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmTestimonialRecord,
  FinFeeRecord,
  MfgFaiRecord,
  PosCompRecord,
  ScmDiscrepancyRecord,
  SlsClaimRecord,
  StoreQuestionRecord,
  SvcCallbackRecord,
} from '../persistence/suite-crest.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const testimonialBody = z.object({
  account: z.string().trim().min(1).max(160),
  quote: z.string().trim().min(1).max(400),
});
export const claimBody = z.object({
  shipment: z.string().trim().min(1).max(80),
  carrier: z.string().trim().min(1).max(160),
});
export const callbackBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  contact: z.string().trim().min(1).max(160),
});
export const compBody = z.object({
  register: z.string().trim().min(1).max(80),
  receipt: z.string().trim().min(1).max(80),
});
export const questionBody = z.object({
  product: z.string().trim().min(1).max(160),
  question: z.string().trim().min(1).max(400),
});
export const discrepancyBody = z.object({
  receipt: z.string().trim().min(1).max(80),
  variance: z.string().trim().min(1).max(200),
});
export const faiBody = z.object({
  job: z.string().trim().min(1).max(80),
  finding: z.string().trim().min(1).max(200),
});
export const feeBody = z.object({
  account: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteCrestService {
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

  async listTestimonials(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmTestimonialRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createTestimonial(actor: Actor, workspaceId: string, body: z.infer<typeof testimonialBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmTestimonialRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        quote: body.quote,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishTestimonial(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Testimonial', CrmTestimonialRecord, 'published');
  }

  async listClaims(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsClaimRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createClaim(actor: Actor, workspaceId: string, body: z.infer<typeof claimBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsClaimRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        shipment: body.shipment,
        carrier: body.carrier,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async fileClaim(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Freight claim', SlsClaimRecord, 'filed');
  }

  async listCallbacks(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcCallbackRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCallback(actor: Actor, workspaceId: string, body: z.infer<typeof callbackBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcCallbackRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        contact: body.contact,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async scheduleCallback(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Callback', SvcCallbackRecord, 'scheduled');
  }

  async listComps(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosCompRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createComp(actor: Actor, workspaceId: string, body: z.infer<typeof compBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosCompRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        receipt: body.receipt,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async compReceipt(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till comp', PosCompRecord, 'comped');
  }

  async listQuestions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreQuestionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createQuestion(actor: Actor, workspaceId: string, body: z.infer<typeof questionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreQuestionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        product: body.product,
        question: body.question,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async answerQuestion(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Product question', StoreQuestionRecord, 'answered');
  }

  async listDiscrepancies(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmDiscrepancyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDiscrepancy(actor: Actor, workspaceId: string, body: z.infer<typeof discrepancyBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmDiscrepancyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        receipt: body.receipt,
        variance: body.variance,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logDiscrepancy(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Receiving discrepancy', ScmDiscrepancyRecord, 'logged');
  }

  async listFai(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgFaiRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createFai(actor: Actor, workspaceId: string, body: z.infer<typeof faiBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgFaiRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        job: body.job,
        finding: body.finding,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async approveFai(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'First-article inspection', MfgFaiRecord, 'approved');
  }

  async listFees(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinFeeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createFee(actor: Actor, workspaceId: string, body: z.infer<typeof feeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinFeeRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async postFee(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Bank fee', FinFeeRecord, 'posted');
  }
}
