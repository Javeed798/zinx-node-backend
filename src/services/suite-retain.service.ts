import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmAttributionRecord,
  CrmAudienceRecord,
  CrmChurnRiskRecord,
  CrmProposalRecord,
  CrmRenewalRecord
} from '../persistence/suite-retain.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const audienceBody = z.object({
  name: z.string().trim().min(1).max(160),
  kind: z.enum(['leads', 'customers', 'partners']).default('leads'),
  size: z.number().int().min(0).max(10_000_000).default(0),
});
export const attributionBody = z.object({
  campaign: z.string().trim().min(1).max(160),
  channel: z.enum(['web', 'email', 'sms', 'event', 'partner']).default('web'),
  touches: z.number().int().min(0).max(1_000_000).default(0),
});
export const proposalBody = z.object({
  title: z.string().trim().min(1).max(160),
  account: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const proposalStatusBody = z.object({
  status: z.enum(['draft', 'sent', 'accepted']),
});
export const renewalBody = z.object({
  account: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
  dueOn: z.string().trim().min(1).max(20),
});
export const churnBody = z.object({
  account: z.string().trim().min(1).max(160),
  reason: z.string().max(2000).default(''),
  risk: z.enum(['low', 'medium', 'high']).default('medium'),
});

export class SuiteRetainService {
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

  async listAudiences(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAudienceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAudience(actor: Actor, workspaceId: string, body: z.infer<typeof audienceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAudienceRecord, { ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)), name: body.name, kind: body.kind, size: body.size });
      await tx.em.save(row);
      return row;
    });
  }

  async listAttributions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAttributionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAttribution(actor: Actor, workspaceId: string, body: z.infer<typeof attributionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAttributionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        campaign: body.campaign,
        channel: body.channel,
        touches: body.touches,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async winAttribution(_actor: Actor, workspaceId: string, attributionId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmAttributionRecord, { where: { id: attributionId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Attribution', attributionId);
      row.status = 'won';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listProposals(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmProposalRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createProposal(actor: Actor, workspaceId: string, body: z.infer<typeof proposalBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmProposalRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        title: body.title,
        account: body.account,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setProposalStatus(_actor: Actor, workspaceId: string, proposalId: string, status: z.infer<typeof proposalStatusBody>['status']) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmProposalRecord, { where: { id: proposalId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Proposal', proposalId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listRenewals(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmRenewalRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRenewal(actor: Actor, workspaceId: string, body: z.infer<typeof renewalBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmRenewalRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        amount: body.amount,
        dueOn: body.dueOn,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async renew(_actor: Actor, workspaceId: string, renewalId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmRenewalRecord, { where: { id: renewalId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Renewal', renewalId);
      row.status = 'renewed';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  async listChurn(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmChurnRiskRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createChurn(actor: Actor, workspaceId: string, body: z.infer<typeof churnBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmChurnRiskRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        account: body.account,
        reason: body.reason,
        risk: body.risk,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async saveChurn(_actor: Actor, workspaceId: string, riskId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmChurnRiskRecord, { where: { id: riskId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Churn risk', riskId);
      row.status = 'saved';
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }
}
