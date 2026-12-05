import type { EntityManager } from 'typeorm';

import type { Database } from '../database/database.js';
import { RoleNavGrant } from '../entities/role-nav-grant.js';
import { NavNodeRecord } from '../persistence/nav-node.record.js';
import { RoleNavGrantRecord } from '../persistence/role-nav-grant.record.js';
import { UserRoleRecord } from '../persistence/user-role.record.js';

export interface EffectiveLevel {
  readonly slug: string;
  readonly level: number;
}

export class RoleNavGrantRepository {
  constructor(private readonly database: Database) {}

  private manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  async listByRole(
    roleId: string,
    executor?: EntityManager,
  ): Promise<RoleNavGrant[]> {
    const rows = await this.manager(executor).find(RoleNavGrantRecord, {
      where: { roleId },
    });

    return rows.map((row) =>
      RoleNavGrant.rehydrate({
        roleId: row.roleId,
        navNodeId: row.navNodeId,
        level: row.level,
        grantedAt: row.grantedAt,
      }),
    );
  }

  async upsert(grant: RoleNavGrant, executor?: EntityManager): Promise<void> {
    await this.manager(executor)
      .createQueryBuilder()
      .insert()
      .into(RoleNavGrantRecord)
      .values({
        roleId: grant.roleId,
        navNodeId: grant.navNodeId,
        level: grant.level,
        grantedAt: grant.grantedAt,
      })
      .orUpdate(['level', 'granted_at'], ['role_id', 'nav_node_id'])
      .execute();
  }

  async remove(
    roleId: string,
    navNodeId: string,
    executor?: EntityManager,
  ): Promise<boolean> {
    const result = await this.manager(executor).delete(RoleNavGrantRecord, {
      roleId,
      navNodeId,
    });

    return (result.affected ?? 0) > 0;
  }

  async deleteAllForRole(roleId: string, executor?: EntityManager): Promise<void> {
    await this.manager(executor).delete(RoleNavGrantRecord, { roleId });
  }

  async effectiveLevelsForUser(
    userId: string,
    executor?: EntityManager,
  ): Promise<EffectiveLevel[]> {
    const rows = await this.manager(executor)
      .createQueryBuilder(RoleNavGrantRecord, 'g')
      .innerJoin(UserRoleRecord, 'ur', 'ur.role_id = g.role_id')
      .innerJoin(NavNodeRecord, 'n', 'n.id = g.nav_node_id')
      .select('n.slug', 'slug')
      .addSelect('MAX(g.level)', 'level')
      .where('ur.user_id = :userId', { userId })
      .andWhere('n.deleted_at IS NULL')
      .groupBy('n.slug')
      .getRawMany<{ slug: string; level: string }>();

    return rows.map((row) => ({ slug: row.slug, level: Number(row.level) }));
  }
}
