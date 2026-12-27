import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmConnectionRecord,
  CrmDomainRegistrationRecord,
  FinFormationRecord,
  PeoAcademicRecord,
  PeoSecureCodingRecord,
  WrkFormulaRecord,
  WrkMailArchiveRecord,
  WrkMessagingRecord,
} from '../persistence/suite-canyon.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

export const domainRegistrationBody = z.object({
  domain: z.string().trim().min(1).max(160),
  registrar: z.string().trim().min(1).max(160),
});
export const formulaBody = z.object({
  compound: z.string().trim().min(1).max(160),
  structure: z.string().trim().min(1).max(160),
});
export const messagingBody = z.object({
  channel: z.string().trim().min(1).max(80),
  recipient: z.string().trim().min(1).max(160),
});
export const connectionBody = z.object({
  contact: z.string().trim().min(1).max(160),
  company: z.string().trim().min(1).max(160),
});
export const secureCodingBody = z.object({
  course: z.string().trim().min(1).max(160),
  audience: z.string().trim().min(1).max(160),
});
export const academicBody = z.object({
  course: z.string().trim().min(1).max(160),
  cohort: z.string().trim().min(1).max(160),
});
export const formationBody = z.object({
  entity: z.string().trim().min(1).max(160),
  jurisdiction: z.string().trim().min(1).max(160),
});
export const mailArchiveBody = z.object({
  mailbox: z.string().trim().min(1).max(160),
  retention: z.string().trim().min(1).max(80),
});

export class SuiteCanyonService {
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

  async listDomainRegistrations(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmDomainRegistrationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createDomainRegistration(actor: Actor, workspaceId: string, body: z.infer<typeof domainRegistrationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmDomainRegistrationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        domain: body.domain,
        registrar: body.registrar,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async registerDomain(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Domain registration', CrmDomainRegistrationRecord, 'registered');
  }

  async listFormulas(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkFormulaRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createFormula(actor: Actor, workspaceId: string, body: z.infer<typeof formulaBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkFormulaRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        compound: body.compound,
        structure: body.structure,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async saveFormula(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Formula', WrkFormulaRecord, 'saved');
  }

  async listMessaging(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkMessagingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMessaging(actor: Actor, workspaceId: string, body: z.infer<typeof messagingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkMessagingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        channel: body.channel,
        recipient: body.recipient,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async queueMessaging(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Message', WrkMessagingRecord, 'queued');
  }

  async listConnections(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmConnectionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createConnection(actor: Actor, workspaceId: string, body: z.infer<typeof connectionBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmConnectionRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        contact: body.contact,
        company: body.company,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async connectContact(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Connection', CrmConnectionRecord, 'connected');
  }

  async listSecureCoding(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoSecureCodingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createSecureCoding(actor: Actor, workspaceId: string, body: z.infer<typeof secureCodingBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoSecureCodingRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        course: body.course,
        audience: body.audience,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async assignSecureCoding(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Secure coding', PeoSecureCodingRecord, 'assigned');
  }

  async listAcademic(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(PeoAcademicRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createAcademic(actor: Actor, workspaceId: string, body: z.infer<typeof academicBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(PeoAcademicRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        course: body.course,
        cohort: body.cohort,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async enrollAcademic(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Academic course', PeoAcademicRecord, 'enrolled');
  }

  async listFormation(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: (await tx.em.find(FinFormationRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } })).map((row) => ({
        ...row,
        entity: row.entityName,
      })),
    }));
  }

  async createFormation(actor: Actor, workspaceId: string, body: z.infer<typeof formationBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinFormationRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        entityName: body.entity,
        jurisdiction: body.jurisdiction,
        status: 'draft',
      });
      await tx.em.save(row);
      return { ...row, entity: row.entityName };
    });
  }

  async fileFormation(_actor: Actor, workspaceId: string, id: string) {
    const row = await this.setStatus(workspaceId, id, 'Formation', FinFormationRecord, 'filed');
    return { ...row, entity: row.entityName };
  }

  async listMailArchive(_actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(WrkMailArchiveRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } }),
    }));
  }

  async createMailArchive(actor: Actor, workspaceId: string, body: z.infer<typeof mailArchiveBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkMailArchiveRecord, {
        ...this.stamp(actor, workspaceId, await this.orgId(tx, workspaceId)),
        mailbox: body.mailbox,
        retention: body.retention,
        status: 'draft',
      });
      await tx.em.save(row);
      return row;
    });
  }

  async archiveMailbox(_actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(workspaceId, id, 'Mail archive', WrkMailArchiveRecord, 'archived');
  }
}
