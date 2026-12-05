import type { EntityManager } from 'typeorm';

import type { Clock } from '../common/clock.js';
import { Role } from '../entities/role.js';
import { RoleNavGrant } from '../entities/role-nav-grant.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import type { RoleNavGrantRepository } from '../repositories/role-nav-grant.repository.js';
import type { RoleRepository } from '../repositories/role.repository.js';
import { AccessLevel } from '../rbac/access-level.js';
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

    for (const role of roles) {
      if (ORG_ADMIN_SLUGS.has(role.slug)) {
        continue;
      }

      const definition = SYSTEM_ROLE_CATALOG.find((item) => item.slug === role.slug);
      if (definition === undefined) {
        continue;
      }

      await this.grants.deleteAllForRole(role.id, executor);

      for (const node of nodes) {
        const level = effectiveGrantLevel(node.slug, definition);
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

  async backfillOrgAdmins(executor?: EntityManager): Promise<void> {
    const userIds = await this.roles.listUserIdsWithSystemSlugs(
      [...ORG_ADMIN_SLUGS],
      executor,
    );

    for (const userId of userIds) {
      await this.assignAllSystemRoles(userId, executor);
    }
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
