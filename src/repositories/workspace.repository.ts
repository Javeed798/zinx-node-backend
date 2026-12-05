import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import type { PageQuery } from '../http/page.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { Workspace } from '../entities/workspace.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { WorkspaceMapper } from '../mappers/workspace.mapper.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import { BaseRepository } from './base.repository.js';

export class WorkspaceRepository extends BaseRepository<
  Workspace,
  string,
  WorkspaceRecord
> {
  constructor(database: Database, mapper: WorkspaceMapper) {
    super(database, mapper);
  }

  async findById(id: string, executor?: EntityManager): Promise<Workspace | null> {
    return this.findOne(id, false, executor);
  }

  async findByIdIncludingDeleted(
    id: string,
    executor?: EntityManager,
  ): Promise<Workspace | null> {
    return this.findOne(id, true, executor);
  }

  async listByOrganization(
    organizationId: string,
    includeDeleted = false,
    page?: PageQuery,
    executor?: EntityManager,
  ): Promise<{ items: Workspace[]; total: number }> {
    const query = this.manager(executor)
      .createQueryBuilder(WorkspaceRecord, 'workspace')
      .where('workspace.organization_id = :organizationId', { organizationId })
      .orderBy('workspace.created_at', 'ASC');

    if (!includeDeleted) {
      query.andWhere('workspace.deleted_at IS NULL');
    }

    const total = await query.clone().getCount();
    if (page) {
      query.skip(page.offset).take(page.pageSize);
    }
    const rows = await query.getMany();
    return { items: rows.map((row) => this.mapper.toDomain(row)), total };
  }

  async findFirstInOrganization(
    organizationId: string,
    executor?: EntityManager,
  ): Promise<Workspace | null> {
    const row = await this.manager(executor).findOne(WorkspaceRecord, {
      where: { organizationId, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async countAliveByOrganization(
    organizationId: string,
    executor?: EntityManager,
  ): Promise<number> {
    return this.manager(executor)
      .createQueryBuilder(WorkspaceRecord, 'workspace')
      .where('workspace.organization_id = :organizationId', { organizationId })
      .andWhere('workspace.deleted_at IS NULL')
      .getCount();
  }

  async save(entity: Workspace, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(WorkspaceRecord, {
      where: { id: entity.id },
    });

    try {
      if (existing === null) {
        await manager.insert(WorkspaceRecord, row);
        return;
      }

      const result = await manager
        .createQueryBuilder()
        .update(WorkspaceRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.version - 1 })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'Workspace was modified by someone else',
          { id: entity.id },
        );
      }
    } catch (error) {
      if (error instanceof ConflictError) {
        throw error;
      }

      if (isUniqueViolation(error)) {
        throw new ConflictError(
          'SLUG_TAKEN',
          'A workspace with this slug already exists',
          { slug: entity.slug },
        );
      }

      throw error;
    }
  }

  private async findOne(
    id: string,
    includeDeleted: boolean,
    executor?: EntityManager,
  ): Promise<Workspace | null> {
    const row = await this.manager(executor).findOne(WorkspaceRecord, {
      where: { id },
    });

    if (row === null) {
      return null;
    }

    if (!includeDeleted && row.deletedAt !== null) {
      return null;
    }

    return this.mapper.toDomain(row);
  }
}
