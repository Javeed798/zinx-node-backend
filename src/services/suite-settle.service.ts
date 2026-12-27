import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCallLogRecord,
  CrmCategoryRecord,
  CrmHelpArticleRecord,
  CrmScoringRuleRecord,
  FinEstimateRecord,
  InsCohortRecord,
  SvcBusinessHoursRecord,
  SvcCannedReplyRecord,
} from '../persistence/suite-settle.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const callLogBody = z.object({
  contact: z.string().trim().min(1).max(160),
  direction: z.enum(['inbound', 'outbound']).default('outbound'),
  minutes: z.number().int().min(0).max(24 * 60).default(0),
  outcome: z.string().max(500).default(''),
});
export const scoringBody = z.object({
  name: z.string().trim().min(1).max(160),
  points: z.number().int().min(0).max(1000).default(0),
});
export const categoryBody = z.object({
  name: z.string().trim().min(1).max(160),
});
export const helpArticleBody = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(8000).default(''),
});
export const cannedBody = z.object({
  name: z.string().trim().min(1).max(160),
  body: z.string().max(4000).default(''),
});
export const hoursBody = z.object({
  name: z.string().trim().min(1).max(160),
  timezone: z.string().trim().min(1).max(80).default('Asia/Kolkata'),
  windowText: z.string().trim().min(1).max(200),
});
export const estimateBody = z.object({
  customer: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const cohortBody = z.object({
  name: z.string().trim().min(1).max(160),
  size: z.number().int().min(0).max(1_000_000).default(0),
});

export class SuiteSettleService {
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

  async listCallLogs(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCallLogRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCallLog(actor: Actor, workspaceId: string, body: z.infer<typeof callLogBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCallLogRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        contact: body.contact,
        direction: body.direction,
        minutes: body.minutes,
        outcome: body.outcome,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async followCallLog(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Call log', CrmCallLogRecord, 'followed');
  }

  async listScoring(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmScoringRuleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createScoring(actor: Actor, workspaceId: string, body: z.infer<typeof scoringBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmScoringRuleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        points: body.points,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateScoring(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Scoring rule', CrmScoringRuleRecord, 'live');
  }

  async listCategories(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCategoryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCategory(actor: Actor, workspaceId: string, body: z.infer<typeof categoryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCategoryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        status: 'active',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async archiveCategory(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Category', CrmCategoryRecord, 'archived');
  }

  async listHelpArticles(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmHelpArticleRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHelpArticle(actor: Actor, workspaceId: string, body: z.infer<typeof helpArticleBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmHelpArticleRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        title: body.title,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishHelpArticle(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Help article', CrmHelpArticleRecord, 'published');
  }

  async listCanned(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcCannedReplyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCanned(actor: Actor, workspaceId: string, body: z.infer<typeof cannedBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcCannedReplyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async readyCanned(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Canned reply', SvcCannedReplyRecord, 'ready');
  }

  async listHours(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcBusinessHoursRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createHours(actor: Actor, workspaceId: string, body: z.infer<typeof hoursBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcBusinessHoursRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        timezone: body.timezone,
        windowText: body.windowText,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateHours(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Business hours', SvcBusinessHoursRecord, 'live');
  }

  async listEstimates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinEstimateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createEstimate(actor: Actor, workspaceId: string, body: z.infer<typeof estimateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinEstimateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        customer: body.customer,
        amount: body.amount,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async sendEstimate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Estimate', FinEstimateRecord, 'sent');
  }

  async acceptEstimate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Estimate', FinEstimateRecord, 'accepted');
  }

  async listCohorts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsCohortRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCohort(actor: Actor, workspaceId: string, body: z.infer<typeof cohortBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsCohortRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        size: body.size,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeCohort(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Cohort', InsCohortRecord, 'closed');
  }
}
