import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import type { PageQuery } from '../http/page.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { User } from '../entities/user.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { UserMapper } from '../mappers/user.mapper.js';
import { AuthOtpRecord } from '../persistence/auth-otp.record.js';
import { MemberRecord } from '../persistence/member.record.js';
import { SessionRecord } from '../persistence/session.record.js';
import { UserNavGrantRecord } from '../persistence/user-nav-grant.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { UserRoleRecord } from '../persistence/user-role.record.js';
import { BaseRepository } from './base.repository.js';

export class UserRepository extends BaseRepository<User, string, UserRecord> {
  constructor(database: Database, mapper: UserMapper) {
    super(database, mapper);
  }

  async findById(id: string, executor?: EntityManager): Promise<User | null> {
    const row = await this.manager(executor).findOne(UserRecord, {
      where: { id, deletedAt: IsNull() },
    });

    if (row === null) {
      return null;
    }

    return this.mapper.toDomain(row);
  }

  async findByEmail(email: string, executor?: EntityManager): Promise<User | null> {
    const row = await this.manager(executor).findOne(UserRecord, {
      where: { email },
    });

    if (row === null || row.deletedAt !== null) {
      return null;
    }

    return this.mapper.toDomain(row);
  }

  async listByOrganization(
    organizationId: string,
    page?: PageQuery,
    executor?: EntityManager,
  ): Promise<{ items: User[]; total: number }> {
    const [rows, total] = await this.manager(executor).findAndCount(UserRecord, {
      where: { organizationId, deletedAt: IsNull() },
      order: { firstName: 'ASC', lastName: 'ASC' },
      skip: page?.offset,
      take: page?.pageSize,
    });

    return { items: rows.map((row) => this.mapper.toDomain(row)), total };
  }

  async countAlive(executor?: EntityManager): Promise<number> {
    return this.manager(executor)
      .createQueryBuilder(UserRecord, 'user')
      .where('user.deleted_at IS NULL')
      .andWhere('user.is_platform_owner = false')
      .getCount();
  }

  async save(entity: User, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(UserRecord, { where: { id: entity.id } });

    try {
      if (existing === null) {
        await manager.insert(UserRecord, row);
        entity.markStored();
        return;
      }

      const result = await manager
        .createQueryBuilder()
        .update(UserRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.storedVersion })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'User was modified by someone else',
          { id: entity.id },
        );
      }
      entity.markStored();
    } catch (error) {
      if (error instanceof ConflictError) {
        throw error;
      }

      if (isUniqueViolation(error)) {
        throw new ConflictError(
          'EMAIL_TAKEN',
          'An account with this email already exists',
          { email: entity.email },
        );
      }

      throw error;
    }
  }

  async removeFailedSignup(userId: string, executor?: EntityManager): Promise<void> {
    const work = async (manager: EntityManager): Promise<void> => {
      await manager.delete(AuthOtpRecord, { userId });
      await manager.delete(SessionRecord, { userId });
      await manager.delete(UserRoleRecord, { userId });
      await manager
        .createQueryBuilder()
        .update(UserNavGrantRecord)
        .set({ grantedBy: null })
        .where('granted_by = :userId', { userId })
        .execute();
      await manager.delete(UserNavGrantRecord, { userId });
      await manager.delete(MemberRecord, { userId });
      await manager.delete(UserRecord, { id: userId });
    };

    if (executor) {
      await work(executor);
      return;
    }

    await this.manager().transaction(work);
  }
}
