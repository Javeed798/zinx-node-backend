import type { EntityManager } from 'typeorm';

import type { Database } from '../database/database.js';
import { UserNavGrant } from '../entities/user-nav-grant.js';
import { NavNodeRecord } from '../persistence/nav-node.record.js';
import { UserNavGrantRecord } from '../persistence/user-nav-grant.record.js';
import type { EffectiveLevel } from './role-nav-grant.repository.js';

export class UserNavGrantRepository {
  constructor(private readonly database: Database) {}

  private manager(executor?: EntityManager): EntityManager {
    return executor ?? this.database.manager;
  }

  async listByUser(
    userId: string,
    executor?: EntityManager,
  ): Promise<UserNavGrant[]> {
    const rows = await this.manager(executor).find(UserNavGrantRecord, {
      where: { userId },
    });

    return rows.map((row) =>
      UserNavGrant.rehydrate({
        userId: row.userId,
        navNodeId: row.navNodeId,
        level: row.level,
        grantedBy: row.grantedBy,
        grantedAt: row.grantedAt,
      }),
    );
  }

  async upsert(grant: UserNavGrant, executor?: EntityManager): Promise<void> {
    await this.manager(executor)
      .createQueryBuilder()
      .insert()
      .into(UserNavGrantRecord)
      .values({
        userId: grant.userId,
        navNodeId: grant.navNodeId,
        level: grant.level,
        grantedBy: grant.grantedBy,
        grantedAt: grant.grantedAt,
      })
      .orUpdate(['level', 'granted_by', 'granted_at'], ['user_id', 'nav_node_id'])
      .execute();
  }

  async remove(
    userId: string,
    navNodeId: string,
    executor?: EntityManager,
  ): Promise<boolean> {
    const result = await this.manager(executor).delete(UserNavGrantRecord, {
      userId,
      navNodeId,
    });

    return (result.affected ?? 0) > 0;
  }

  async effectiveLevelsForUser(
    userId: string,
    executor?: EntityManager,
  ): Promise<EffectiveLevel[]> {
    const rows = await this.manager(executor)
      .createQueryBuilder(UserNavGrantRecord, 'g')
      .innerJoin(NavNodeRecord, 'n', 'n.id = g.nav_node_id')
      .select('n.slug', 'slug')
      .addSelect('g.level', 'level')
      .where('g.user_id = :userId', { userId })
      .andWhere('n.deleted_at IS NULL')
      .getRawMany<{ slug: string; level: string }>();

    return rows.map((row) => ({ slug: row.slug, level: Number(row.level) }));
  }
}
