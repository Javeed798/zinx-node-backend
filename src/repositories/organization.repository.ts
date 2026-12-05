import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { Organization } from '../entities/organization.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { OrganizationMapper } from '../mappers/organization.mapper.js';
import { OrganizationRecord } from '../persistence/organization.record.js';
import { BaseRepository } from './base.repository.js';

export class OrganizationRepository extends BaseRepository<
  Organization,
  string,
  OrganizationRecord
> {
  constructor(database: Database, mapper: OrganizationMapper) {
    super(database, mapper);
  }

  async findById(
    id: string,
    executor?: EntityManager,
  ): Promise<Organization | null> {
    const row = await this.manager(executor).findOne(OrganizationRecord, {
      where: { id, deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async findByOwnerUserId(
    ownerUserId: string,
    executor?: EntityManager,
  ): Promise<Organization | null> {
    const row = await this.manager(executor).findOne(OrganizationRecord, {
      where: { ownerUserId, deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async findAlive(executor?: EntityManager): Promise<Organization | null> {
    const row = await this.manager(executor).findOne(OrganizationRecord, {
      where: { deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async save(entity: Organization, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(OrganizationRecord, {
      where: { id: entity.id },
    });

    try {
      if (existing === null) {
        await manager.insert(OrganizationRecord, row);
        return;
      }

      const result = await manager
        .createQueryBuilder()
        .update(OrganizationRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.version - 1 })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'Organization was modified by someone else',
          { id: entity.id },
        );
      }
    } catch (error) {
      if (error instanceof ConflictError) {
        throw error;
      }

      if (isUniqueViolation(error)) {
        throw new ConflictError(
          'ORGANIZATION_EXISTS',
          'This account already has an organization',
          { ownerUserId: entity.ownerUserId },
        );
      }

      throw error;
    }
  }
}
