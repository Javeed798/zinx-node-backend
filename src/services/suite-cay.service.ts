import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmAccountHierarchyRecord,
  CrmDuplicateRecord,
  CrmFieldHistoryRecord,
  CrmWealthRecord,
  FinElectronicPaymentRecord,
  FinTaxProvisionRecord,
  InsCustomerVoiceRecord,
  MfgMasterPlanningRecord,
  PeoIdentityAccessRecord,
  ShpMerchandisingRecord,
  SlsPartnerCommissionRecord,
  SvcSwarmingRecord,
} from '../persistence/suite-cay.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const duplicateBody = z.object({
  matchKey: z.string().trim().min(1).max(160),
  recordName: z.string().trim().min(1).max(160),
});
export const accountHierarchyBody = z.object({
  parent: z.string().trim().min(1).max(160),
  child: z.string().trim().min(1).max(160),
});
export const fieldHistoryBody = z.object({
  recordRef: z.string().trim().min(1).max(160),
  fieldName: z.string().trim().min(1).max(160),
});
export const wealthBody = z.object({
  household: z.string().trim().min(1).max(160),
  advisor: z.string().trim().min(1).max(160),
});
export const swarmingBody = z.object({
  ticketRef: z.string().trim().min(1).max(160),
  member: z.string().trim().min(1).max(160),
});
export const taxProvisionBody = z.object({
  period: z.string().trim().min(1).max(160),
  taxName: z.string().trim().min(1).max(160),
});
export const electronicPaymentBody = z.object({
  paymentRef: z.string().trim().min(1).max(160),
  bank: z.string().trim().min(1).max(160),
});
export const merchandisingBody = z.object({
  assortment: z.string().trim().min(1).max(160),
  storeName: z.string().trim().min(1).max(160),
});
export const customerVoiceBody = z.object({
  survey: z.string().trim().min(1).max(160),
  audience: z.string().trim().min(1).max(160),
});
export const identityAccessBody = z.object({
  person: z.string().trim().min(1).max(160),
  policy: z.string().trim().min(1).max(160),
});
export const masterPlanningBody = z.object({
  planName: z.string().trim().min(1).max(160),
  horizon: z.string().trim().min(1).max(160),
});
export const partnerCommissionBody = z.object({
  partner: z.string().trim().min(1).max(160),
  payout: z.string().trim().min(1).max(160),
});

export class SuiteCayService {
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

  async listDuplicates(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDuplicateRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createDuplicate(actor: Actor, workspaceId: string, body: z.infer<typeof duplicateBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmDuplicateRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        matchKey: body.matchKey,
        recordName: body.recordName,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async mergeDuplicate(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Duplicate', CrmDuplicateRecord, 'merged');
  }

  async listAccountHierarchy(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmAccountHierarchyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createAccountHierarchy(actor: Actor, workspaceId: string, body: z.infer<typeof accountHierarchyBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmAccountHierarchyRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        parent: body.parent,
        child: body.child,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async linkAccountHierarchy(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Account hierarchy', CrmAccountHierarchyRecord, 'linked');
  }

  async listFieldHistory(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmFieldHistoryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createFieldHistory(actor: Actor, workspaceId: string, body: z.infer<typeof fieldHistoryBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmFieldHistoryRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        recordRef: body.recordRef,
        fieldName: body.fieldName,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async captureFieldHistory(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Field history', CrmFieldHistoryRecord, 'captured');
  }

  async listWealth(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmWealthRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createWealth(actor: Actor, workspaceId: string, body: z.infer<typeof wealthBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmWealthRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        household: body.household,
        advisor: body.advisor,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async adviseWealth(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Wealth advising', CrmWealthRecord, 'advised');
  }

  async listSwarming(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SvcSwarmingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createSwarming(actor: Actor, workspaceId: string, body: z.infer<typeof swarmingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SvcSwarmingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        ticketRef: body.ticketRef,
        member: body.member,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async swarmCase(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Case swarm', SvcSwarmingRecord, 'swarmed');
  }

  async listTaxProvision(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinTaxProvisionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createTaxProvision(actor: Actor, workspaceId: string, body: z.infer<typeof taxProvisionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinTaxProvisionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        period: body.period,
        taxName: body.taxName,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async provisionTax(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Tax provision', FinTaxProvisionRecord, 'provisioned');
  }

  async listElectronicPayments(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(FinElectronicPaymentRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createElectronicPayment(actor: Actor, workspaceId: string, body: z.infer<typeof electronicPaymentBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinElectronicPaymentRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        paymentRef: body.paymentRef,
        bank: body.bank,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async releaseElectronicPayment(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Electronic payment', FinElectronicPaymentRecord, 'released');
  }

  async listMerchandising(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(ShpMerchandisingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createMerchandising(actor: Actor, workspaceId: string, body: z.infer<typeof merchandisingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(ShpMerchandisingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        assortment: body.assortment,
        storeName: body.storeName,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async publishMerchandising(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Merchandising', ShpMerchandisingRecord, 'published');
  }

  async listCustomerVoice(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(InsCustomerVoiceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createCustomerVoice(actor: Actor, workspaceId: string, body: z.infer<typeof customerVoiceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(InsCustomerVoiceRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        survey: body.survey,
        audience: body.audience,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async collectCustomerVoice(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Customer voice', InsCustomerVoiceRecord, 'collected');
  }

  async listIdentityAccess(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoIdentityAccessRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createIdentityAccess(actor: Actor, workspaceId: string, body: z.infer<typeof identityAccessBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoIdentityAccessRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        person: body.person,
        policy: body.policy,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async grantIdentityAccess(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Identity access', PeoIdentityAccessRecord, 'granted');
  }

  async listMasterPlanning(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(MfgMasterPlanningRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createMasterPlanning(actor: Actor, workspaceId: string, body: z.infer<typeof masterPlanningBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(MfgMasterPlanningRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        planName: body.planName,
        horizon: body.horizon,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async planMaster(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Master planning', MfgMasterPlanningRecord, 'planned');
  }

  async listPartnerCommissions(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(SlsPartnerCommissionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }
  async createPartnerCommission(actor: Actor, workspaceId: string, body: z.infer<typeof partnerCommissionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsPartnerCommissionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        partner: body.partner,
        payout: body.payout,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }
  async settlePartnerCommission(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Partner commission', SlsPartnerCommissionRecord, 'settled');
  }
}
