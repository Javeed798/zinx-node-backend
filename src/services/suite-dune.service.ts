import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCaseStudyRecord,
  FinRefundRecord,
  MfgAndonRecord,
  PosExchangeRecord,
  ScmInboundQcRecord,
  SlsPodRecord,
  StoreCreditRecord,
  SvcIncidentRecord,
} from '../persistence/suite-dune.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const caseStudyBody = z.object({
  account: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(200),
});
export const podBody = z.object({
  delivery: z.string().trim().min(1).max(80),
  signer: z.string().trim().min(1).max(160),
});
export const incidentBody = z.object({
  ticket: z.string().trim().min(1).max(80),
  impact: z.string().trim().min(1).max(200),
});
export const exchangeBody = z.object({
  register: z.string().trim().min(1).max(80),
  receipt: z.string().trim().min(1).max(80),
});
export const creditBody = z.object({
  customer: z.string().trim().min(1).max(160),
  amount: z.string().trim().min(1).max(40),
});
export const inboundQcBody = z.object({
  receipt: z.string().trim().min(1).max(80),
  finding: z.string().trim().min(1).max(200),
});
export const andonBody = z.object({
  line: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200),
});
export const refundBody = z.object({
  payment: z.string().trim().min(1).max(80),
  amount: z.string().trim().min(1).max(40),
});

export class SuiteDuneService {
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

  async listCaseStudies(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCaseStudyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCaseStudy(actor: Actor, workspaceId: string, body: z.infer<typeof caseStudyBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCaseStudyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        title: body.title,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishCaseStudy(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Case study', CrmCaseStudyRecord, 'published');
  }

  async listPods(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsPodRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createPod(actor: Actor, workspaceId: string, body: z.infer<typeof podBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsPodRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        delivery: body.delivery,
        signer: body.signer,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async signPod(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Proof of delivery', SlsPodRecord, 'signed');
  }

  async listIncidents(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcIncidentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createIncident(actor: Actor, workspaceId: string, body: z.infer<typeof incidentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcIncidentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticket: body.ticket,
        impact: body.impact,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async openIncident(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Incident', SvcIncidentRecord, 'opened');
  }

  async listExchanges(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosExchangeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createExchange(actor: Actor, workspaceId: string, body: z.infer<typeof exchangeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosExchangeRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        receipt: body.receipt,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async exchangeReceipt(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Till exchange', PosExchangeRecord, 'exchanged');
  }

  async listCredits(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreCreditRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCredit(actor: Actor, workspaceId: string, body: z.infer<typeof creditBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreCreditRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async issueCredit(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Store credit', StoreCreditRecord, 'issued');
  }

  async listInboundQc(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ScmInboundQcRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createInboundQc(actor: Actor, workspaceId: string, body: z.infer<typeof inboundQcBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ScmInboundQcRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        receipt: body.receipt,
        finding: body.finding,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async passInboundQc(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Inbound QC', ScmInboundQcRecord, 'passed');
  }

  async listAndons(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgAndonRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAndon(actor: Actor, workspaceId: string, body: z.infer<typeof andonBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgAndonRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        line: body.line,
        reason: body.reason,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async raiseAndon(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Andon', MfgAndonRecord, 'raised');
  }

  async listRefunds(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinRefundRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRefund(actor: Actor, workspaceId: string, body: z.infer<typeof refundBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinRefundRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        payment: body.payment,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async refundPayment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Refund', FinRefundRecord, 'refunded');
  }
}
