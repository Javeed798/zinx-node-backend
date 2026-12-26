import type { RedisClient } from '../cache/redis-client.js';
import { CacheKeyBuilder } from '../platform/cache/cache-key.js';
import type { Platform } from '../platform/facade.js';
import { SqlQuery } from '../platform/sql/query-prototype.js';
import { AccessLevel } from './access-level.js';
import { InvalidatePermissionsCommand } from './invalidate-permissions.command.js';

export interface PermissionActor {
  readonly userId: string;
  readonly isSuper: boolean;
  readonly isOrgAdmin?: boolean;
}

const CACHE_TTL_SECONDS = 300;
const VERSION_KEY = 'znx:perms:ver';

const PERMISSION_LEVELS = new SqlQuery(
  `SELECT slug, MAX(level)::int AS level
     FROM (
       SELECT n.slug AS slug, g.level AS level
         FROM core_role_nav_grants g
         JOIN core_user_roles ur ON ur.role_id = g.role_id
         JOIN core_roles rl ON rl.id = g.role_id AND rl.deleted_at IS NULL
         JOIN core_nav_nodes n ON n.id = g.nav_node_id
        WHERE ur.user_id = $1
          AND n.deleted_at IS NULL
       UNION ALL
       SELECT n.slug, g.level
         FROM core_user_nav_grants g
         JOIN core_nav_nodes n ON n.id = g.nav_node_id
        WHERE g.user_id = $1
          AND n.deleted_at IS NULL
     ) levels
    GROUP BY slug`,
);

/**
 * Effective level on a nav slug is max(role grants, direct user grants).
 * The read is one SQL statement inside a read-only transaction.
 * The result sits in the cache mesh (memory, then Redis).
 */
export class PermissionService {
  constructor(
    private readonly redis: RedisClient,
    private readonly platform: Platform,
  ) {}

  async levelFor(actor: PermissionActor, navSlug: string): Promise<number> {
    if (actor.isSuper || actor.isOrgAdmin === true) {
      return AccessLevel.ALL;
    }

    const levels = await this.levelsForUser(actor);
    return levels[navSlug] ?? 0;
  }

  /** Highest effective level on any nav slug in a family (e.g. `crm.contacts` → `crm.contacts.all`, …). */
  async levelForFamily(actor: PermissionActor, familyPrefix: string): Promise<number> {
    if (actor.isSuper || actor.isOrgAdmin === true) {
      return AccessLevel.ALL;
    }

    const levels = await this.levelsForUser(actor);
    let max = 0;
    for (const [slug, level] of Object.entries(levels)) {
      if (slug === familyPrefix || slug.startsWith(`${familyPrefix}.`)) {
        max = Math.max(max, level);
      }
    }
    return max;
  }

  async levelsForUser(actor: PermissionActor): Promise<Record<string, number>> {
    if (actor.isSuper || actor.isOrgAdmin === true) {
      return {};
    }

    const version = (await this.redis.get(VERSION_KEY)) ?? '0';
    const cacheKey = new CacheKeyBuilder()
      .namespace('perms')
      .part(version)
      .part(actor.userId)
      .build();
    const cached = await this.platform.cache.get(cacheKey);

    if (cached !== null) {
      try {
        return JSON.parse(cached) as Record<string, number>;
      } catch {
        // Corrupt cache — recompute.
      }
    }

    const levels = await this.load(actor.userId);
    await this.platform.cache.set(cacheKey, JSON.stringify(levels), CACHE_TTL_SECONDS);
    return levels;
  }

  async invalidate(): Promise<void> {
    await this.platform.commands.execute(new InvalidatePermissionsCommand());
  }

  private async load(userId: string): Promise<Record<string, number>> {
    const query = PERMISSION_LEVELS.clone([userId]);
    const rows = await this.platform.sql.read((sql) =>
      sql.query<{ slug: string; level: number | string }>(query.text, query.params),
    );
    const map: Record<string, number> = {};

    for (const row of rows) {
      const level = typeof row.level === 'number' ? row.level : Number(row.level);
      map[row.slug] = Math.max(map[row.slug] ?? 0, level);
    }

    return map;
  }
}
