import { randomUUID } from 'node:crypto';

import type { CreateManpowerPlanBody, UpdateManpowerPlanBody } from '../../dtos/people/manpower.schema.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { ManpowerRepository } from '../../repositories/people/manpower.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess } from './people-access.js';

export const MANPOWER_SLUG = 'people.manpower';

export class ManpowerService {
  private readonly repo = new ManpowerRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  async list(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, MANPOWER_SLUG);
      const found = await this.repo.list(tx, workspaceId, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateManpowerPlanBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, MANPOWER_SLUG);
      this.access.requireHr(scope, 'Only HR can create manpower plans');
      await this.repo.insert(tx, {
        id,
        organizationId: scope.organizationId,
        workspaceId,
        title: input.title,
        departmentId: input.departmentId ?? null,
        designationId: input.designationId ?? null,
        fiscalYear: input.fiscalYear ?? null,
        periodLabel: input.periodLabel ?? null,
        targetHeadcount: input.targetHeadcount,
        status: input.status ?? 'draft',
        notes: input.notes ?? null,
        createdBy: actor.userId,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, MANPOWER_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Manpower plan', id);
      return row;
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateManpowerPlanBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, MANPOWER_SLUG);
      this.access.requireHr(scope, 'Only HR can update manpower plans');
      const ok = await this.repo.update(tx, workspaceId, id, input);
      if (!ok) throw new NotFoundError('Manpower plan', id);
    });
    return this.get(actor, workspaceId, id);
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, MANPOWER_SLUG);
      this.access.requireHr(scope, 'Only HR can delete manpower plans');
      const ok = await this.repo.softDelete(tx, workspaceId, id);
      if (!ok) throw new NotFoundError('Manpower plan', id);
    });
  }
}
