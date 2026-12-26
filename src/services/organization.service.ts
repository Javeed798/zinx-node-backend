import type { Clock } from '../common/clock.js';
import type { Database } from '../database/database.js';
import { Organization } from '../entities/organization.js';
import type { User } from '../entities/user.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { OrganizationRepository } from '../repositories/organization.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';
import type { OrganizationType } from '../types/organization.js';
import type { EntitlementService } from '../billing/entitlement.service.js';

export class OrganizationService {
  constructor(
    private readonly clock: Clock,
    private readonly database: Database,
    private readonly organizations: OrganizationRepository,
    private readonly users: UserRepository,
    /** In development each signup may found its own organization. */
    private readonly multiOrganization = false,
    private readonly entitlements: EntitlementService | null = null,
  ) {}

  async getMine(actor: Actor): Promise<Organization> {
    const organization = await this.findForActor(actor);

    if (organization === null) {
      throw new NotFoundError('Organization');
    }

    return organization;
  }

  async create(
    actor: Actor,
    input: {
      name: string;
      type: OrganizationType;
      memberCount: number;
      timezone?: string;
    },
  ): Promise<Organization> {
    const user = await this.requireUser(actor.userId);
    const existing = await this.findForUser(user);

    if (existing !== null) {
      throw new ConflictError(
        'ORGANIZATION_EXISTS',
        'This account already has an organization',
      );
    }

    const living = this.multiOrganization ? null : await this.organizations.findAlive();
    if (living !== null) {
      throw new ConflictError(
        'ORGANIZATION_EXISTS',
        'This deployment already has an organization',
      );
    }

    const organization = Organization.create(
      {
        name: input.name,
        type: input.type,
        memberCount: input.memberCount,
        ownerUserId: user.id,
        timezone: input.timezone ?? user.timezone,
      },
      this.clock,
    );
    user.attachOrganization(organization.id, this.clock);

    await this.database.transaction(async (manager) => {
      await this.organizations.save(organization, manager);
      await this.users.save(user, manager);
    });

    if (this.entitlements) await this.entitlements.startTrial(organization.id, actor.userId);

    return organization;
  }

  async update(
    actor: Actor,
    input: {
      name?: string;
      type?: OrganizationType;
      memberCount?: number;
      timezone?: string;
    },
    expectedVersion?: number,
  ): Promise<Organization> {
    const organization = await this.getMine(actor);
    if (!actor.isOrgAdmin && !actor.isSuper && organization.ownerUserId !== actor.userId) {
      throw new AuthorizationError('FORBIDDEN', 'Only organization admins can edit the organization');
    }

    if (expectedVersion !== undefined && organization.version !== expectedVersion) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Organization was modified by someone else',
        { id: organization.id, version: organization.version },
      );
    }

    const before = organization.version;
    organization.applyDetails(input, this.clock);

    if (organization.version !== before) {
      await this.organizations.save(organization);
    }

    return organization;
  }

  async findForActor(actor: Actor): Promise<Organization | null> {
    if (actor.organizationId !== null) {
      return this.organizations.findById(actor.organizationId);
    }

    const user = await this.users.findById(actor.userId);
    if (user === null) {
      return null;
    }

    return this.findForUser(user);
  }

  async listPeople(actor: Actor, page?: PageQuery) {
    const organization = await this.getMine(actor);
    const found = await this.users.listByOrganization(organization.id, page);
    return page ? pageOf(found.items, found.total, page) : found;
  }

  async findForUser(user: User): Promise<Organization | null> {
    if (user.organizationId !== null) {
      return this.organizations.findById(user.organizationId);
    }

    return this.organizations.findByOwnerUserId(user.id);
  }

  private async requireUser(id: string): Promise<User> {
    const user = await this.users.findById(id);

    if (user === null) {
      throw new NotFoundError('User', id);
    }

    return user;
  }
}
