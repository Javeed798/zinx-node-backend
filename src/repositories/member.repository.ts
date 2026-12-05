import type { EntityManager } from 'typeorm';
import { IsNull } from 'typeorm';

import type { Database } from '../database/database.js';
import type { PageQuery } from '../http/page.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { Member } from '../entities/member.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { MemberMapper } from '../mappers/member.mapper.js';
import { MemberRecord } from '../persistence/member.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { BaseRepository } from './base.repository.js';

export interface MemberSeat {
  readonly member: Member;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
}

export class MemberRepository extends BaseRepository<Member, string, MemberRecord> {
  constructor(database: Database, mapper: MemberMapper) {
    super(database, mapper);
  }

  async findById(id: string, executor?: EntityManager): Promise<Member | null> {
    const row = await this.manager(executor).findOne(MemberRecord, {
      where: { id, deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async listByUser(userId: string, executor?: EntityManager): Promise<Member[]> {
    const rows = await this.manager(executor).find(MemberRecord, {
      where: { userId, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async listByWorkspace(
    workspaceId: string,
    executor?: EntityManager,
  ): Promise<Member[]> {
    const rows = await this.manager(executor).find(MemberRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async listSeatsByWorkspace(
    workspaceId: string,
    page?: PageQuery,
    executor?: EntityManager,
  ): Promise<{ items: MemberSeat[]; total: number }> {
    const [rows, total] = await this.manager(executor).findAndCount(MemberRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
      skip: page?.offset,
      take: page?.pageSize,
    });
    const members = rows.map((row) => this.mapper.toDomain(row));
    if (members.length === 0) {
      return { items: [], total };
    }

    const users = await this.manager(executor)
      .createQueryBuilder(UserRecord, 'usr')
      .where('usr.id IN (:...ids)', { ids: members.map((item) => item.userId) })
      .getMany();
    const byId = new Map(users.map((user) => [user.id, user]));

    return {
      total,
      items: members.map((member) => {
        const user = byId.get(member.userId);
        return {
          member,
          firstName: user?.firstName ?? '',
          lastName: user?.lastName ?? '',
          email: user?.email ?? '',
        };
      }),
    };
  }

  async save(entity: Member, executor?: EntityManager): Promise<void> {
    try {
      await this.manager(executor).insert(MemberRecord, this.mapper.toRow(entity));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          'MEMBER_EXISTS',
          'This user is already a member of the workspace',
          { userId: entity.userId, workspaceId: entity.workspaceId },
        );
      }

      throw error;
    }
  }
}
