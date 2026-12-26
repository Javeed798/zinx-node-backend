import type { Clock } from '../common/clock.js';
import { Member } from '../entities/member.js';
import { Workspace } from '../entities/workspace.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { MemberRepository, MemberSeat } from '../repositories/member.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { WorkspaceRepository } from '../repositories/workspace.repository.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';
import type { OrganizationService } from './organization.service.js';
import type { EmployeeLinkService } from './people/employee-link.service.js';

export class WorkspaceService {
  constructor(
    private readonly clock: Clock,
    private readonly workspaces: WorkspaceRepository,
    private readonly members: MemberRepository,
    private readonly users: UserRepository,
    private readonly organizations: OrganizationService,
    private readonly employees: EmployeeLinkService | null = null,
  ) {}

  async list(actor: Actor, includeDeleted = false, page?: PageQuery) {
    const organization = await this.requireOrganization(actor);
    const found = await this.workspaces.listByOrganization(organization.id, includeDeleted, page);
    return page ? pageOf(found.items, found.total, page) : found;
  }

  async getById(
    actor: Actor,
    id: string,
    includeDeleted = false,
  ): Promise<Workspace> {
    const organization = await this.requireOrganization(actor);
    const workspace = includeDeleted
      ? await this.workspaces.findByIdIncludingDeleted(id)
      : await this.workspaces.findById(id);

    if (workspace === null || workspace.organizationId !== organization.id) {
      throw new NotFoundError('Workspace', id);
    }

    return workspace;
  }

  async create(
    actor: Actor,
    input: { name: string; slug: string; timezone?: string; locale?: string },
  ): Promise<Workspace> {
    const organization = await this.requireOrganization(actor);
    const workspace = Workspace.create(
      {
        organizationId: organization.id,
        name: input.name,
        slug: input.slug,
        timezone: input.timezone ?? organization.timezone,
        locale: input.locale,
      },
      this.clock,
    );

    await this.workspaces.save(workspace);
    await this.members.save(
      Member.grant(
        {
          workspaceId: workspace.id,
          userId: actor.userId,
          role: 'admin',
          seatType: 'full',
        },
        this.clock,
      ),
    );
    await this.rememberWorkspace(actor.userId, workspace.id);

    // The founder is an employee of their own workspace from day one, already active.
    const founder = await this.users.findById(actor.userId);
    if (this.employees !== null && founder !== null) {
      await this.employees.ensure({
        organizationId: organization.id,
        workspaceId: workspace.id,
        userId: founder.id,
        email: founder.email,
        firstName: founder.firstName,
        lastName: founder.lastName,
        jobTitle: 'Owner',
        status: 'active',
        createdBy: founder.id,
      });
    }

    return workspace;
  }

  async update(
    actor: Actor,
    id: string,
    input: {
      name?: string;
      slug?: string;
      timezone?: string;
      locale?: string;
      description?: string | null;
      industry?: string | null;
      companySize?: string | null;
      preferences?: Partial<Workspace['preferences']>;
    },
    expectedVersion?: number,
  ): Promise<Workspace> {
    const workspace = await this.requireAlive(actor, id, expectedVersion);
    const before = workspace.version;
    workspace.applyDetails(input, this.clock);

    if (workspace.version !== before) {
      await this.workspaces.save(workspace);
    }

    return workspace;
  }

  async archive(
    actor: Actor,
    id: string,
    expectedVersion?: number,
  ): Promise<Workspace> {
    const organization = await this.requireOrganization(actor);
    const workspace = await this.requireAlive(actor, id, expectedVersion);
    const living = await this.workspaces.countAliveByOrganization(organization.id);
    workspace.archive(this.clock, living);
    await this.workspaces.save(workspace);
    await this.forgetWorkspace(actor.userId, workspace.id);
    return workspace;
  }

  async restore(
    actor: Actor,
    id: string,
    expectedVersion?: number,
  ): Promise<Workspace> {
    const organization = await this.requireOrganization(actor);
    const workspace = await this.workspaces.findByIdIncludingDeleted(id);

    if (workspace === null || workspace.organizationId !== organization.id) {
      throw new NotFoundError('Workspace', id);
    }

    this.assertVersion(workspace, expectedVersion);
    workspace.restore(this.clock);
    await this.workspaces.save(workspace);
    return workspace;
  }

  async listMembers(actor: Actor, workspaceId: string, page?: PageQuery) {
    await this.getById(actor, workspaceId);
    const found = await this.members.listSeatsByWorkspace(workspaceId, page);
    return page ? pageOf(found.items, found.total, page) : found;
  }

  private async rememberWorkspace(userId: string, workspaceId: string): Promise<void> {
    const user = await this.users.findById(userId);
    if (user === null) {
      return;
    }

    user.setLastWorkspaceId(workspaceId, this.clock);
    await this.users.save(user);
  }

  private async forgetWorkspace(userId: string, workspaceId: string): Promise<void> {
    const user = await this.users.findById(userId);
    if (user === null || user.lastWorkspaceId !== workspaceId) {
      return;
    }

    user.setLastWorkspaceId(null, this.clock);
    await this.users.save(user);
  }

  private async requireOrganization(actor: Actor) {
    const organization = await this.organizations.findForActor(actor);

    if (organization === null) {
      throw new ConflictError(
        'ORGANIZATION_REQUIRED',
        'Create your organization before creating a workspace',
      );
    }

    return organization;
  }

  private async requireAlive(
    actor: Actor,
    id: string,
    expectedVersion?: number,
  ): Promise<Workspace> {
    const workspace = await this.getById(actor, id);
    this.assertVersion(workspace, expectedVersion);
    return workspace;
  }

  private assertVersion(workspace: Workspace, expectedVersion?: number): void {
    if (expectedVersion !== undefined && workspace.version !== expectedVersion) {
      throw new ConflictError(
        'VERSION_CONFLICT',
        'Workspace was modified by someone else',
        { id: workspace.id, version: workspace.version },
      );
    }
  }
}
