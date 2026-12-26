import { ORG_ADMIN_SLUGS, SYSTEM_ROLE_SLUGS } from '../catalog/system-roles.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import type { Clock } from '../common/clock.js';
import { Role } from '../entities/role.js';
import { RoleNavGrant } from '../entities/role-nav-grant.js';
import type { User } from '../entities/user.js';
import { ConflictError } from '../errors/conflict-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import type { RoleNavGrantRepository } from '../repositories/role-nav-grant.repository.js';
import type { RoleRepository } from '../repositories/role.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { UserNavGrantRepository } from '../repositories/user-nav-grant.repository.js';
import { AccessLevel } from '../rbac/access-level.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';

export class RoleService {
  constructor(
    private readonly clock: Clock,
    private readonly roles: RoleRepository,
    private readonly grants: RoleNavGrantRepository,
    private readonly navNodes: NavNodeRepository,
    private readonly users: UserRepository,
    private readonly permissions: PermissionService,
    private readonly userGrants: UserNavGrantRepository,
  ) {}

  async list(actor: Actor, includeDeleted = false, page?: PageQuery) {
    const found = await this.roles.listVisible(actor.organizationId, includeDeleted, undefined, page);
    return page ? pageOf(found.items, found.total, page) : found;
  }

  async getById(actor: Actor, id: string): Promise<Role> {
    return this.requireRole(id, undefined, actor);
  }

  async create(
    actor: Actor,
    input: { slug: string; name: string; description?: string | null },
  ): Promise<Role> {
    if (SYSTEM_ROLE_SLUGS.has(input.slug.trim().toLowerCase())) {
      throw new ConflictError(
        'RESERVED_SLUG',
        'That slug is reserved for a default system role',
        { slug: input.slug },
      );
    }

    if (actor.isSuper) {
      const role = Role.create(
        {
          slug: input.slug,
          name: input.name,
          description: input.description ?? null,
          isPlatform: true,
        },
        this.clock,
      );
      await this.roles.save(role);
      const adminIds = await this.roles.listUserIdsWithSystemSlugs([
        ...ORG_ADMIN_SLUGS,
      ]);
      for (const userId of adminIds) {
        await this.roles.assignUser({ userId, roleId: role.id });
      }
      await this.permissions.invalidate();
      return role;
    }

    if (actor.organizationId === null) {
      throw new DomainError(
        'ORGANIZATION_REQUIRED',
        'Create your organization before adding a role',
      );
    }

    const role = Role.create(
      {
        slug: input.slug,
        name: input.name,
        description: input.description ?? null,
        organizationId: actor.organizationId,
      },
      this.clock,
    );
    await this.roles.save(role);
    return role;
  }

  async update(
    _actor: Actor,
    id: string,
    input: { name?: string; description?: string | null },
    expectedVersion?: number,
  ): Promise<Role> {
    const role = await this.requireRole(id, expectedVersion, _actor);
    const before = role.version;
    role.applyDetails(input, this.clock);

    if (role.version !== before) {
      await this.roles.save(role);
    }

    return role;
  }

  async archive(_actor: Actor, id: string, expectedVersion?: number): Promise<Role> {
    const found = await this.requireRole(id, expectedVersion, _actor);
    found.archive(this.clock);
    await this.roles.save(found);
    await this.permissions.invalidate();
    return found;
  }

  async restore(_actor: Actor, id: string, expectedVersion?: number): Promise<Role> {
    const found = await this.roles.findByIdIncludingDeleted(id);

    if (found === null) {
      throw new NotFoundError('Role', id);
    }

    this.assertVersion(found, expectedVersion);
    found.restore(this.clock);
    await this.roles.save(found);
    await this.permissions.invalidate();
    return found;
  }

  async assignUser(actor: Actor, roleId: string, userId: string): Promise<void> {
    await this.requireRole(roleId, undefined, actor);
    const user = await this.requireUser(userId);
    if (
      !actor.isSuper &&
      user.organizationId !== actor.organizationId
    ) {
      throw new NotFoundError('User', userId);
    }
    await this.roles.assignUser({ userId, roleId });
    await this.permissions.invalidate();
  }

  async unassignUser(_actor: Actor, roleId: string, userId: string): Promise<void> {
    await this.requireRole(roleId);
    await this.roles.unassignUser(userId, roleId);
    await this.permissions.invalidate();
  }

  async listGrants(_actor: Actor, roleId: string): Promise<RoleNavGrant[]> {
    const role = await this.requireRole(roleId);
    if (ORG_ADMIN_SLUGS.has(role.slug)) {
      const nodes = await this.navNodes.list(false);
      const now = this.clock.now();
      return nodes.map((node) =>
        RoleNavGrant.grant({ roleId: role.id, navNodeId: node.id, level: AccessLevel.ALL }, now),
      );
    }
    return this.grants.listByRole(roleId);
  }

  /**
   * What this person can actually do in each room: the highest level from any
   * of their roles, raised by any direct grant. Owner and Admin resolve to All.
   */
  async effectiveAccess(
    actor: Actor,
    userId: string,
  ): Promise<{ navNodeId: string; level: number; source: string }[]> {
    const user = await this.requireUser(userId);
    if (user.organizationId !== actor.organizationId && !actor.isSuper) {
      throw new NotFoundError('User', userId);
    }

    const nodes = await this.navNodes.list(false);
    const roles = await this.roles.listForUser(userId);
    const levels = new Map<string, { level: number; source: string }>();

    if (roles.some((role) => ORG_ADMIN_SLUGS.has(role.slug))) {
      const adminRole = roles.find((role) => ORG_ADMIN_SLUGS.has(role.slug));
      return nodes.map((node) => ({
        navNodeId: node.id,
        level: AccessLevel.ALL,
        source: adminRole?.name ?? 'Admin',
      }));
    }

    for (const role of roles) {
      for (const grant of await this.grants.listByRole(role.id)) {
        const current = levels.get(grant.navNodeId);
        if (current === undefined || grant.level > current.level) {
          levels.set(grant.navNodeId, { level: grant.level, source: role.name });
        } else if (grant.level === current.level && !current.source.includes(role.name)) {
          current.source = `${current.source}, ${role.name}`;
        }
      }
    }

    for (const grant of await this.userGrants.listByUser(userId)) {
      const current = levels.get(grant.navNodeId);
      if (current === undefined || grant.level > current.level) {
        levels.set(grant.navNodeId, { level: grant.level, source: 'Direct grant' });
      }
    }

    return [...levels.entries()].map(([navNodeId, value]) => ({ navNodeId, ...value }));
  }

  async listForUser(actor: Actor, userId: string): Promise<Role[]> {
    const user = await this.requireUser(userId);
    if (user.organizationId !== actor.organizationId && !actor.isSuper) {
      throw new NotFoundError('User', userId);
    }

    return this.roles.listForUser(userId);
  }

  async setGrant(
    actor: Actor,
    roleId: string,
    navNodeId: string,
    level: number,
  ): Promise<RoleNavGrant> {
    const role = await this.requireRole(roleId, undefined, actor);

    if (ORG_ADMIN_SLUGS.has(role.slug)) {
      throw new DomainError(
        'SYSTEM_ROLE',
        'Owner and Admin already see every room',
        { id: role.id },
      );
    }

    if (role.organizationId === null && !actor.isSuper) {
      throw new AuthorizationError(
        'FORBIDDEN',
        'Only the product owner can change a shared role',
      );
    }

    await this.requireNavNode(navNodeId);
    const built = RoleNavGrant.grant({ roleId, navNodeId, level }, this.clock.now());
    await this.grants.upsert(built);
    await this.permissions.invalidate();
    return built;
  }

  async removeGrant(actor: Actor, roleId: string, navNodeId: string): Promise<void> {
    const role = await this.requireRole(roleId, undefined, actor);
    if (role.organizationId === null && !actor.isSuper) {
      throw new AuthorizationError(
        'FORBIDDEN',
        'Only the product owner can change a shared role',
      );
    }

    const removed = await this.grants.remove(roleId, navNodeId);
    if (removed) {
      await this.permissions.invalidate();
    }
  }

  private async requireRole(
    id: string,
    expectedVersion?: number,
    actor?: Actor,
  ): Promise<Role> {
    const role = await this.roles.findById(id);

    if (role === null) {
      throw new NotFoundError('Role', id);
    }

    if (
      actor !== undefined &&
      role.organizationId !== null &&
      role.organizationId !== actor.organizationId &&
      !actor.isSuper
    ) {
      throw new NotFoundError('Role', id);
    }

    this.assertVersion(role, expectedVersion);
    return role;
  }

  private async requireUser(id: string): Promise<User> {
    const user = await this.users.findById(id);

    if (user === null) {
      throw new NotFoundError('User', id);
    }

    return user;
  }

  private async requireNavNode(id: string): Promise<void> {
    const node = await this.navNodes.findById(id);

    if (node === null) {
      throw new NotFoundError('NavNode', id);
    }
  }

  private assertVersion(role: Role, expectedVersion?: number): void {
    if (expectedVersion !== undefined && role.version !== expectedVersion) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Role was modified by someone else',
        { id: role.id, version: role.version },
      );
    }
  }
}
