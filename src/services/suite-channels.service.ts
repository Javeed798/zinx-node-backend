import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import {
  CrmLegalContractRecord
} from '../persistence/suite-channels.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { Actor } from '../types/actor.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const legalContractBody = z.object({
  title: z.string().trim().min(1).max(200),
  counterparty: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(40000),
  startsOn: isoDate.nullable().optional(),
  endsOn: isoDate.nullable().optional(),
});

export class SuiteChannelsService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly frontendUrl: string,
  ) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listContracts(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => ({
      items: await tx.em.find(CrmLegalContractRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } }),
    }));
  }

  async createContract(actor: Actor, workspaceId: string, body: z.infer<typeof legalContractBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CrmLegalContractRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        counterparty: body.counterparty,
        body: body.body,
        status: 'draft',
        startsOn: body.startsOn ?? null,
        endsOn: body.endsOn ?? null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  async setContractStatus(actor: Actor, workspaceId: string, contractId: string, status: string) {
    const allowed = ['draft', 'in_review', 'signed', 'expired', 'terminated'];
    if (!allowed.includes(status)) throw new ValidationError({ status: 'Invalid contract status' });
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmLegalContractRecord, { where: { id: contractId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Contract', contractId);
      row.status = status;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }
}
