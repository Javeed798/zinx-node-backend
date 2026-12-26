import type { EntityManager } from 'typeorm';

import type { PageQuery } from '../http/page.js';
import { IsNull } from 'typeorm';

import { INVITE_CAPABLE_SLUGS, ORG_ADMIN_SLUGS } from '../catalog/system-roles.js';
import type { Database } from '../database/database.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import { Role } from '../entities/role.js';
import type { User } from '../entities/user.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { RoleMapper } from '../mappers/role.mapper.js';
import { RoleRecord } from '../persistence/role.record.js';
import { UserRoleRecord } from '../persistence/user-role.record.js';
import { BaseRepository } from './base.repository.js';

export interface RoleSummary {
  readonly roleIds: string[];
  readonly slugs: string[];
  readonly isSuper: boolean;
  readonly isOrgAdmin: boolean;
  readonly canInvite: boolean;
}

export class RoleRepository extends BaseRepository<Role, string, RoleRecord> {
  constructor(database: Database, mapper: RoleMapper) {
    super(database, mapper);
  }

  async findById(id: string, executor?: EntityManager): Promise<Role | null> {
    return this.findOne(id, false, executor);
  }

  async findByIdIncludingDeleted(
    id: string,
    executor?: EntityManager,
  ): Promise<Role | null> {
    return this.findOne(id, true, executor);
  }

  async findBySlug(slug: string, executor?: EntityManager): Promise<Role | null> {
    const row = await this.manager(executor).findOne(RoleRecord, {
      where: { slug, deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async findSystemBySlug(slug: string, executor?: EntityManager): Promise<Role | null> {
    const row = await this.manager(executor).findOne(RoleRecord, {
      where: { slug, isSystem: true, deletedAt: IsNull() },
    });

    return row === null ? null : this.mapper.toDomain(row);
  }

  async listVisible(
    organizationId: string | null,
    includeDeleted = false,
    executor?: EntityManager,
    page?: PageQuery,
  ): Promise<{ items: Role[]; total: number }> {
    const query = this.manager(executor)
      .createQueryBuilder(RoleRecord, 'role')
      .orderBy('role.is_system', 'DESC')
      .addOrderBy('role.created_at', 'ASC');

    if (!includeDeleted) {
      query.andWhere('role.deleted_at IS NULL');
    }

    if (organizationId === null) {
      query.andWhere('role.organization_id IS NULL');
    } else {
      query.andWhere(
        '(role.organization_id IS NULL OR role.organization_id = :organizationId)',
        { organizationId },
      );
    }

    const total = await query.clone().getCount();
    if (page) {
      query.skip(page.offset).take(page.pageSize);
    }
    const rows = await query.getMany();
    return { items: rows.map((row) => this.mapper.toDomain(row)), total };
  }

  async listPlatform(executor?: EntityManager): Promise<Role[]> {
    const rows = await this.manager(executor).find(RoleRecord, {
      where: { isSystem: false, organizationId: IsNull(), deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async listSystem(executor?: EntityManager): Promise<Role[]> {
    const rows = await this.manager(executor).find(RoleRecord, {
      where: { isSystem: true, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async listUserIdsWithSystemSlugs(
    slugs: string[],
    executor?: EntityManager,
  ): Promise<string[]> {
    if (slugs.length === 0) {
      return [];
    }

    const rows = await this.manager(executor)
      .createQueryBuilder(UserRoleRecord, 'ur')
      .innerJoin(RoleRecord, 'r', 'r.id = ur.role_id')
      .innerJoin('core_users', 'u', 'u.id = ur.user_id AND u.deleted_at IS NULL')
      .select('ur.user_id', 'userId')
      .distinct(true)
      .where('r.slug IN (:...slugs)', { slugs })
      .andWhere('r.is_system = true')
      .andWhere('r.deleted_at IS NULL')
      .getRawMany<{ userId: string }>();

    return rows.map((row) => row.userId);
  }

  async listForUser(userId: string, executor?: EntityManager): Promise<Role[]> {
    const rows = await this.manager(executor)
      .createQueryBuilder(RoleRecord, 'role')
      .innerJoin(UserRoleRecord, 'ur', 'ur.role_id = role.id')
      .where('ur.user_id = :userId', { userId })
      .andWhere('role.deleted_at IS NULL')
      .orderBy('role.is_system', 'DESC')
      .addOrderBy('role.name', 'ASC')
      .getMany();

    return rows.map((row) => this.mapper.toDomain(row));
  }

  async list(includeDeleted = false, executor?: EntityManager): Promise<Role[]> {
    const query = this.manager(executor)
      .createQueryBuilder(RoleRecord, 'role')
      .orderBy('role.created_at', 'ASC');

    if (!includeDeleted) {
      query.andWhere('role.deleted_at IS NULL');
    }

    const rows = await query.getMany();
    return rows.map((row) => this.mapper.toDomain(row));
  }

  async save(entity: Role, executor?: EntityManager): Promise<void> {
    const manager = this.manager(executor);
    const row = this.mapper.toRow(entity);
    const existing = await manager.findOne(RoleRecord, { where: { id: entity.id } });

    try {
      if (existing === null) {
        await manager.insert(RoleRecord, row);
        return;
      }

      const result = await manager
        .createQueryBuilder()
        .update(RoleRecord)
        .set(row)
        .where('id = :id', { id: entity.id })
        .andWhere('version = :version', { version: entity.version - 1 })
        .execute();

      if (result.affected === 0) {
        throw new ConflictError(
          'VERSION_CONFLICT',
          'Role was modified by someone else',
          { id: entity.id },
        );
      }
    } catch (error) {
      if (error instanceof ConflictError) {
        throw error;
      }

      if (isUniqueViolation(error)) {
        throw new ConflictError('SLUG_TAKEN', 'A role with this slug already exists', {
          slug: entity.slug,
        });
      }

      throw error;
    }
  }

  async assignUser(
    input: { userId: string; roleId: string },
    executor?: EntityManager,
  ): Promise<void> {
    await this.manager(executor)
      .createQueryBuilder()
      .insert()
      .into(UserRoleRecord)
      .values({
        userId: input.userId,
        roleId: input.roleId,
        grantedAt: new Date(),
      })
      .orIgnore()
      .execute();
  }

  async unassignUser(
    userId: string,
    roleId: string,
    executor?: EntityManager,
  ): Promise<void> {
    await this.manager(executor).delete(UserRoleRecord, { userId, roleId });
  }

  async summariseForUser(
    user: User,
    executor?: EntityManager,
  ): Promise<RoleSummary> {
    const rows = await this.manager(executor)
      .createQueryBuilder(UserRoleRecord, 'ur')
      .innerJoin(RoleRecord, 'r', 'r.id = ur.role_id')
      .select(['r.id as id', 'r.slug as slug'])
      .where('ur.user_id = :userId', { userId: user.id })
      .andWhere('r.deleted_at IS NULL')
      .getRawMany<{ id: string; slug: string }>();

    const slugs = rows.map((row) => row.slug);
    const isSuper = user.isPlatformOwner;
    const isOrgAdmin = slugs.some((slug) => ORG_ADMIN_SLUGS.has(slug));

    return {
      roleIds: rows.map((row) => row.id),
      slugs,
      isSuper,
      isOrgAdmin,
      canInvite: isSuper || isOrgAdmin || slugs.some((slug) => INVITE_CAPABLE_SLUGS.has(slug)),
    };
  }

  private async findOne(
    id: string,
    includeDeleted: boolean,
    executor?: EntityManager,
  ): Promise<Role | null> {
    const row = await this.manager(executor).findOne(RoleRecord, { where: { id } });

    if (row === null) {
      return null;
    }

    if (!includeDeleted && row.deletedAt !== null) {
      return null;
    }

    return this.mapper.toDomain(row);
  }
}
