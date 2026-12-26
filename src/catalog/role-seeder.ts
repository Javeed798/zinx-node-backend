import type { EntityManager } from 'typeorm';

import type { Clock } from '../common/clock.js';
import { Role } from '../entities/role.js';
import { RoleNavGrant } from '../entities/role-nav-grant.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import type { RoleNavGrantRepository } from '../repositories/role-nav-grant.repository.js';
import type { RoleRepository } from '../repositories/role.repository.js';
import { AccessLevel } from '../rbac/access-level.js';

/** Self-service rooms every role needs so a new joiner can finish onboarding. */
const SELF_ONBOARDING_SLUGS = new Set([
  'people',
  'people.my-onboarding',
  'people.my-profile',
  'people.documents',
  'people.notifications',
]);
import {
  ORG_ADMIN_SLUGS,
  SYSTEM_ROLE_CATALOG,
  effectiveGrantLevel,
} from './system-roles.js';

export class RoleSeeder {
  constructor(
    private readonly clock: Clock,
    private readonly roles: RoleRepository,
    private readonly navNodes: NavNodeRepository,
    private readonly grants: RoleNavGrantRepository,
  ) {}

  async ensureSystemRoles(executor?: EntityManager): Promise<Role[]> {
    const result: Role[] = [];

    for (const definition of SYSTEM_ROLE_CATALOG) {
      let role =
        (await this.roles.findSystemBySlug(definition.slug, executor)) ??
        (await this.roles.findBySlug(definition.slug, executor));

      if (role === null) {
        role = Role.create(
          {
            slug: definition.slug,
            name: definition.name,
            description: definition.description,
            isSystem: true,
          },
          this.clock,
        );
        await this.roles.save(role, executor);
      } else if (!role.isSystem || role.organizationId !== null) {
        role.adoptAsSystem(this.clock);
        await this.roles.save(role, executor);
      }

      result.push(role);
    }

    return result;
  }

  async seedSpecialistGrants(executor?: EntityManager): Promise<void> {
    const roles = await this.ensureSystemRoles(executor);
    const nodes = await this.navNodes.list(false, executor);
    const now = this.clock.now();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const ancestorsOf = (parentId: string | null): string[] => {
      const slugs: string[] = [];
      for (let id = parentId; id !== null && slugs.length < 16; ) {
        const parent = byId.get(id);
        if (parent === undefined) break;
        slugs.push(parent.slug);
        id = parent.parentId;
      }
      return slugs;
    };

    for (const role of roles) {
      if (ORG_ADMIN_SLUGS.has(role.slug)) {
        // Owner and Admin hold every room at All. Stored (not implied) so the
        // permission screens show the real level instead of an empty "Off".
        for (const node of nodes) {
          await this.grants.upsert(
            RoleNavGrant.grant({ roleId: role.id, navNodeId: node.id, level: AccessLevel.ALL }, now),
            executor,
          );
        }
        continue;
      }

      const definition = SYSTEM_ROLE_CATALOG.find((item) => item.slug === role.slug);
      if (definition === undefined) {
        continue;
      }

      await this.grants.deleteAllForRole(role.id, executor);

      for (const node of nodes) {
        const level = effectiveGrantLevel(node.slug, definition, ancestorsOf(node.parentId));
        if (level === null) {
          continue;
        }

        await this.grants.upsert(
          RoleNavGrant.grant(
            {
              roleId: role.id,
              navNodeId: node.id,
              level,
            },
            now,
          ),
          executor,
        );
      }

      // Everyone can reach their own onboarding, whatever specialist role they were invited with.
      // Never lowers a level the role already has.
      for (const node of nodes) {
        if (!SELF_ONBOARDING_SLUGS.has(node.slug)) continue;
        const current = effectiveGrantLevel(node.slug, definition, ancestorsOf(node.parentId));
        if (current !== null && current >= AccessLevel.WRITE) continue;
        await this.grants.upsert(
          RoleNavGrant.grant({ roleId: role.id, navNodeId: node.id, level: AccessLevel.WRITE }, now),
          executor,
        );
      }
    }
  }

  /** A new signup founds the organization, so it holds the Owner role and nothing else. */
  async assignOwnerRole(userId: string, executor?: EntityManager): Promise<void> {
    const roles = await this.ensureSystemRoles(executor);
    const owner = roles.find((role) => role.slug === 'owner');
    if (owner !== undefined) {
      await this.roles.assignUser({ userId, roleId: owner.id }, executor);
    }
  }

  async assignAllSystemRoles(
    userId: string,
    executor?: EntityManager,
  ): Promise<void> {
    const roles = await this.ensureSystemRoles(executor);
    for (const role of roles) {
      await this.roles.assignUser({ userId, roleId: role.id }, executor);
    }

    const shared = await this.roles.listPlatform(executor);
    for (const role of shared) {
      await this.roles.assignUser({ userId, roleId: role.id }, executor);
    }
  }

  /**
   * Owners and admins get full access from the role itself (see PermissionService),
   * so startup no longer piles every system role onto them. Existing assignments are kept.
   */
  async backfillOrgAdmins(_executor?: EntityManager): Promise<void> {
    return;
  }

  async grantNodeToOrgAdmins(
    navNodeId: string,
    executor?: EntityManager,
  ): Promise<void> {
    const now = this.clock.now();

    for (const slug of ORG_ADMIN_SLUGS) {
      const role = await this.roles.findSystemBySlug(slug, executor);
      if (role === null) {
        continue;
      }

      await this.grants.upsert(
        RoleNavGrant.grant(
          { roleId: role.id, navNodeId, level: AccessLevel.ALL },
          now,
        ),
        executor,
      );
    }
  }
}
