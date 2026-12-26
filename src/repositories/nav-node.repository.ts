import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { NavNode } from '../entities/nav-node.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { NavNodeMapper } from '../mappers/nav-node.mapper.js';
import { NavNodeRecord } from '../persistence/nav-node.record.js';
import { BaseRepository } from './base.repository.js';

export class NavNodeRepository extends BaseRepository<
  NavNode,
  string,
  NavNodeRecord
> {
  constructor(database: Database, mapper: NavNodeMapper) {
    super(database, mapper);
  }

  async findById(id: string, executor?: EntityManager): Promise<NavNode | null> {
    return this.findOne(id, false, executor);
  }

  async findByIdIncludingDeleted(
    id: string,
    executor?: EntityManager,
  ): Promise<NavNode | null> {
    return this.findOne(id, true, executor);
  }

  async findBySlug(slug: string, executor?: EntityManager): Promise<NavNode | null> {
    const row = await this.manager(executor).findOne(NavNodeRecord, {
      where: { slug: slug.trim().toLowerCase(), deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async list(includeDeleted = false, executor?: EntityManager): Promise<NavNode[]> {
    const query = this.manager(executor)
      .createQueryBuilder(NavNodeRecord, 'node')
      .orderBy('node.position', 'ASC')
      .addOrderBy('node.created_at', 'ASC');

    if (!includeDeleted) {
      query.andWhere('node.deleted_at IS NULL');
    }

    const rows = await query.getMany();
    return rows.map((row) => this.mapper.toDomain(row));
  }

  async countChildren(parentId: string, executor?: EntityManager): Promise<number> {
    return this.manager(executor)
      .createQueryBuilder(NavNodeRecord, 'node')
      .where('node.parent_id = :parentId', { parentId })
      .andWhere('node.deleted_at IS NULL')
      .getCount();
  }

  async save(entity: NavNode, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(NavNodeRecord, {
      where: { id: entity.id },
    });

    try {
      if (existing === null) {
        await manager.insert(NavNodeRecord, row);
        return;
      }

      const result = await manager
        .createQueryBuilder()
        .update(NavNodeRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.version - 1 })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'Navigation node was modified by someone else',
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
          'A navigation node with this slug already exists',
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
  ): Promise<NavNode | null> {
    const row = await this.manager(executor).findOne(NavNodeRecord, { where: { id } });

    if (row === null) {
      return null;
    }

    if (!includeDeleted && row.deletedAt !== null) {
      return null;
    }

    return this.mapper.toDomain(row);
  }
}
