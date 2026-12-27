import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmCampaignReportRecord,
  CrmConversationRecord,
  InsAlertRecord,
  MfgRoutingRecord,
  PosDrawerRecord,
  StoreCouponRecord,
  SvcMacroRecord,
  SvcQueueRecord,
} from '../persistence/suite-unify.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const conversationBody = z.object({
  contact: z.string().trim().min(1).max(160),
  channel: z.enum(['email', 'call', 'chat', 'meeting']).default('email'),
  summary: z.string().trim().min(1).max(400),
});
export const campaignReportBody = z.object({
  name: z.string().trim().min(1).max(160),
  campaign: z.string().trim().min(1).max(160),
  metric: z.string().trim().min(1).max(80).default('count'),
});
export const queueBody = z.object({
  name: z.string().trim().min(1).max(160),
  team: z.string().trim().min(1).max(160),
});
export const macroBody = z.object({
  name: z.string().trim().min(1).max(160),
  body: z.string().max(8000).default(''),
});
export const drawerBody = z.object({
  register: z.string().trim().min(1).max(160),
  amount: z.number().int().min(0).max(1_000_000_000).default(0),
});
export const couponBody = z.object({
  code: z.string().trim().min(1).max(40),
  percent: z.number().int().min(0).max(100).default(0),
});
export const routingBody = z.object({
  name: z.string().trim().min(1).max(160),
  steps: z.string().max(4000).default(''),
});
export const alertBody = z.object({
  name: z.string().trim().min(1).max(160),
  metric: z.string().trim().min(1).max(160),
});

export class SuiteUnifyService {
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

  async listConversations(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmConversationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createConversation(actor: Actor, workspaceId: string, body: z.infer<typeof conversationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmConversationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        contact: body.contact,
        channel: body.channel,
        summary: body.summary,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async logConversation(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Conversation', CrmConversationRecord, 'logged');
  }

  async listCampaignReports(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmCampaignReportRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCampaignReport(actor: Actor, workspaceId: string, body: z.infer<typeof campaignReportBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmCampaignReportRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        campaign: body.campaign,
        metric: body.metric,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishCampaignReport(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Campaign report', CrmCampaignReportRecord, 'published');
  }

  async listQueues(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcQueueRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createQueue(actor: Actor, workspaceId: string, body: z.infer<typeof queueBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcQueueRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        team: body.team,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateQueue(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Queue', SvcQueueRecord, 'live');
  }

  async listMacros(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcMacroRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMacro(actor: Actor, workspaceId: string, body: z.infer<typeof macroBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcMacroRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        body: body.body,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async readyMacro(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Macro', SvcMacroRecord, 'ready');
  }

  async listDrawers(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PosDrawerRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDrawer(actor: Actor, workspaceId: string, body: z.infer<typeof drawerBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PosDrawerRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        register: body.register,
        amount: body.amount,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeDrawer(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Cash drawer', PosDrawerRecord, 'closed');
  }

  async listCoupons(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(StoreCouponRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createCoupon(actor: Actor, workspaceId: string, body: z.infer<typeof couponBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(StoreCouponRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        code: body.code,
        percent: body.percent,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateCoupon(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Coupon', StoreCouponRecord, 'live');
  }

  async listRoutings(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgRoutingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createRouting(actor: Actor, workspaceId: string, body: z.infer<typeof routingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgRoutingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        steps: body.steps,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async activateRouting(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Routing', MfgRoutingRecord, 'live');
  }

  async listAlerts(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsAlertRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAlert(actor: Actor, workspaceId: string, body: z.infer<typeof alertBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsAlertRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        name: body.name,
        metric: body.metric,
        status: 'open',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async closeAlert(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Alert', InsAlertRecord, 'closed');
  }
}
