import type { Clock } from '../common/clock.js';
import { ORG_ADMIN_SLUGS } from '../catalog/system-roles.js';
import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { Database } from '../database/database.js';
import { Invitation } from '../entities/invitation.js';
import { Member } from '../entities/member.js';
import type { Organization } from '../entities/organization.js';
import type { Role } from '../entities/role.js';
import { User } from '../entities/user.js';
import type { Workspace } from '../entities/workspace.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { DomainError } from '../errors/domain-error.js';
import { ExternalServiceError } from '../errors/external-service-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import type { InvitationRepository } from '../repositories/invitation.repository.js';
import type { MemberRepository } from '../repositories/member.repository.js';
import type { OrganizationRepository } from '../repositories/organization.repository.js';
import type { RoleRepository } from '../repositories/role.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { WorkspaceRepository } from '../repositories/workspace.repository.js';
import { OutboxMessageBuilder, Topics } from '../platform/messaging/message.js';
import type { OutboxRelay } from '../platform/messaging/outbox.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';
import type { AuthService, AuthenticatedResult } from './auth.service.js';
import type { WorkspacePolicyGuard } from './workspace-policy-guard.js';
import type { WorkspaceSettingsReader } from './workspace-settings-reader.js';
import type { EmployeeLinkService } from './people/employee-link.service.js';
import type { EntitlementService } from '../billing/entitlement.service.js';

type OnboardingStarter = (actor: Actor, workspaceId: string, employeeId: string) => Promise<unknown>;

export interface InvitationView {
  readonly invitation: Invitation;
  readonly role: Role | null;
  readonly workspaces: Workspace[];
}

export interface InvitationPreview {
  readonly invitation: Invitation;
  readonly organization: Organization;
  readonly role: Role | null;
  readonly workspaces: Workspace[];
}

export class InvitationService {
  constructor(
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly database: Database,
    private readonly hasher: PasswordHasher,
    private readonly mailer: Mailer,
    private readonly invitations: InvitationRepository,
    private readonly users: UserRepository,
    private readonly organizations: OrganizationRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly members: MemberRepository,
    private readonly roles: RoleRepository,
    private readonly auth: AuthService,
    private readonly outbox: OutboxRelay,
    private readonly settingsReader: WorkspaceSettingsReader,
    private readonly policy: WorkspacePolicyGuard,
    private readonly employees: EmployeeLinkService,
    private readonly entitlements: EntitlementService | null = null,
  ) {}

  private startOnboarding: OnboardingStarter | null = null;

  /** Wired after the People module exists (it is built after this service). */
  bindOnboarding(starter: OnboardingStarter): void {
    this.startOnboarding = starter;
  }

  /**
   * One employee row per invited workspace, in `pending`, plus the default
   * onboarding. Until HR completes that onboarding the person can sign in but
   * only reach their onboarding pages.
   */
  private async linkEmployees(
    actor: Actor,
    user: { id: string; email: string; firstName: string; lastName: string },
    roleName: string,
    workspaces: readonly Workspace[],
  ): Promise<void> {
    for (const workspace of workspaces) {
      try {
        const employeeId = await this.employees.ensure({
          organizationId: workspace.organizationId ?? actor.organizationId ?? '',
          workspaceId: workspace.id,
          userId: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          jobTitle: roleName,
          status: 'pending',
          createdBy: actor.userId,
        });
        if (this.startOnboarding !== null && (await this.employees.onboardingHold(user.id, workspace.id))) {
          await this.startOnboarding(actor, workspace.id, employeeId);
        }
      } catch (error) {
        this.logger.error(
          { err: error instanceof Error ? error.message : String(error), userId: user.id, workspaceId: workspace.id },
          'employee link failed after invite',
        );
      }
    }
  }

  async list(actor: Actor, page?: PageQuery) {
    this.assertCanInvite(actor);
    const organizationId = this.requireOrganizationId(actor);
    const found = await this.invitations.listByOrganization(organizationId, page);
    const items = await Promise.all(found.items.map((invitation) => this.toView(invitation)));
    return page ? pageOf(items, found.total, page) : { items, total: found.total };
  }

  /**
   * Creates a user + role + workspace membership for a new employee record.
   * Login stays disabled until HR onboarding completes (`User.provisionEmployee`).
   */
  async provisionEmployee(
    actor: Actor,
    input: {
      email: string;
      firstName: string;
      lastName: string;
      roleId: string;
      workspaceIds: string[];
      password: string;
    },
  ): Promise<{ userId: string }> {
    const organizationId = this.requireOrganizationId(actor);
    const email = User.assertEmail(input.email);
    const orgProfile = await this.settingsReader.profileForOrganization(organizationId);
    this.policy.assertInviteEmail(orgProfile, email);
    this.policy.assertPassword(orgProfile, input.password);

    const role = await this.requireAssignableRole(actor, input.roleId);
    const workspaceIds = [...new Set(input.workspaceIds)];
    const workspaces = await this.requireWorkspaces(organizationId, workspaceIds);

    const existingUser = await this.users.findByEmail(email);
    if (existingUser !== null && existingUser.organizationId !== organizationId) {
      throw new ConflictError('EMAIL_TAKEN', 'That email already belongs to another organization', { email });
    }
    if (existingUser !== null) {
      throw new ConflictError('EMAIL_TAKEN', 'A user with this email already exists in your organization', { email });
    }

    const pending = await this.invitations.findPendingByEmail(organizationId, email);
    if (pending !== null) {
      throw new ConflictError('INVITE_PENDING', 'An open invitation already exists for this email', { email });
    }

    const passwordHash = await this.hasher.hash(input.password);
    const createdUser = User.provisionEmployee(
      {
        email,
        passwordHash,
        firstName: User.assertName(input.firstName, 'firstName'),
        lastName: User.assertName(input.lastName, 'lastName'),
      },
      this.clock,
    );
    createdUser.attachOrganization(organizationId, this.clock);
    createdUser.setLastWorkspaceId(workspaceIds[0] ?? null, this.clock);

    const token = randomToken();
    const invitation = Invitation.create(
      {
        email,
        organizationId,
        roleId: role.id,
        invitedBy: actor.userId,
        createdUserId: createdUser.id,
        tokenHash: hashToken(token),
        passwordHash,
        ttlSeconds: this.config.invitationTtlSeconds,
        workspaceIds,
      },
      this.clock,
    );
    invitation.accept(this.clock);

    await this.database.transaction(async (manager) => {
      await this.users.save(createdUser, manager);
      await this.roles.assignUser({ userId: createdUser.id, roleId: role.id }, manager);
      for (const workspace of workspaces) {
        try {
          await this.members.save(
            Member.grant(
              { workspaceId: workspace.id, userId: createdUser.id, role: 'member', seatType: 'full' },
              this.clock,
            ),
            manager,
          );
        } catch (error) {
          if (!(error instanceof ConflictError)) throw error;
        }
      }
      await this.invitations.save(invitation, manager);
    });

    await this.linkEmployees(actor, createdUser, role.name, workspaces);
    return { userId: createdUser.id };
  }

  async create(
    actor: Actor,
    input: {
      email: string;
      roleId: string;
      workspaceIds: string[];
      password: string;
    },
  ): Promise<InvitationView> {
    this.assertCanInvite(actor);
    const organizationId = this.requireOrganizationId(actor);
    if (this.entitlements) await this.entitlements.requireSeat(organizationId);
    const email = User.assertEmail(input.email);
    const orgProfile = await this.settingsReader.profileForOrganization(organizationId);
    this.policy.assertInviteEmail(orgProfile, email);
    this.policy.assertPassword(orgProfile, input.password);

    const role = await this.requireAssignableRole(actor, input.roleId);
    const workspaceIds = [...new Set(input.workspaceIds)];
    const workspaces = await this.requireWorkspaces(organizationId, workspaceIds);

    const existingUser = await this.users.findByEmail(email);
    if (existingUser !== null && existingUser.organizationId !== organizationId) {
      throw new ConflictError(
        'EMAIL_TAKEN',
        'That email already belongs to another organization',
        { email },
      );
    }

    const pending = await this.invitations.findPendingByEmail(organizationId, email);
    if (pending !== null) {
      throw new ConflictError(
        'INVITE_PENDING',
        'An open invitation already exists for this email',
        { email },
      );
    }

    const passwordHash = await this.hasher.hash(input.password);
    const token = randomToken();
    const createdUser =
      existingUser ??
      User.invite(
        {
          email,
          passwordHash,
          firstName: nameFromEmail(email),
          lastName: 'Guest',
        },
        this.clock,
      );

    if (existingUser === null) {
      createdUser.attachOrganization(organizationId, this.clock);
      createdUser.setLastWorkspaceId(workspaceIds[0] ?? null, this.clock);
    } else if (createdUser.lastWorkspaceId === null) {
      createdUser.setLastWorkspaceId(workspaceIds[0] ?? null, this.clock);
    }

    const invitation = Invitation.create(
      {
        email,
        organizationId,
        roleId: role.id,
        invitedBy: actor.userId,
        createdUserId: createdUser.id,
        tokenHash: hashToken(token),
        passwordHash,
        ttlSeconds: this.config.invitationTtlSeconds,
        workspaceIds,
      },
      this.clock,
    );

    await this.database.transaction(async (manager) => {
      if (existingUser === null) {
        await this.users.save(createdUser, manager);
      } else {
        await this.users.save(createdUser, manager);
      }

      await this.roles.assignUser(
        { userId: createdUser.id, roleId: role.id },
        manager,
      );

      for (const workspace of workspaces) {
        try {
          await this.members.save(
            Member.grant(
              {
                workspaceId: workspace.id,
                userId: createdUser.id,
                role: 'member',
                seatType: 'full',
              },
              this.clock,
            ),
            manager,
          );
        } catch (error) {
          if (!(error instanceof ConflictError)) {
            throw error;
          }
        }
      }

      await this.invitations.save(invitation, manager);
    });

    await this.linkEmployees(actor, createdUser, role.name, workspaces);
    await this.sendInviteEmail(email, token, workspaces[0]?.name ?? 'the workspace');
    return this.toView(invitation);
  }

  async preview(token: string): Promise<InvitationPreview> {
    const invitation = await this.requireByToken(token);
    invitation.assertAcceptable(this.clock.now());

    const organization = await this.organizations.findById(invitation.organizationId);
    if (organization === null) {
      throw new NotFoundError('Organization', invitation.organizationId);
    }

    const view = await this.toView(invitation);
    return { ...view, organization };
  }

  async accept(
    token: string,
    input: { firstName: string; lastName: string; newPassword: string },
    meta: { userAgent?: string; ip?: string },
  ): Promise<AuthenticatedResult> {
    const invitation = await this.requireByToken(token);
    invitation.assertAcceptable(this.clock.now());
    const orgProfile = await this.settingsReader.profileForOrganization(invitation.organizationId);
    this.policy.assertPassword(orgProfile, input.newPassword);

    if (invitation.createdUserId === null) {
      throw new DomainError('INVITATION_CLOSED', 'This invitation is no longer open');
    }

    const user = await this.users.findById(invitation.createdUserId);
    if (user === null) {
      throw new NotFoundError('User', invitation.createdUserId);
    }

    user.applyProfile(
      { firstName: input.firstName, lastName: input.lastName },
      this.clock,
    );
    await this.employees.renameFromUser(user.id, user.firstName, user.lastName);
    user.replacePasswordHash(await this.hasher.hash(input.newPassword), this.clock);
    invitation.accept(this.clock);

    await this.database.transaction(async (manager) => {
      await this.users.save(user, manager);
      await this.invitations.save(invitation, manager);
      const at = new Date().toISOString();
      await this.outbox.enqueue(
        {
          query: (text, params) =>
            manager.query(text, params === undefined ? undefined : [...params]),
        },
        new OutboxMessageBuilder()
          .topic(Topics.domain)
          .key(invitation.id)
          .payload({
            type: 'invitation.accepted',
            at,
            invitationId: invitation.id,
            organizationId: invitation.organizationId,
            userId: user.id,
          })
          .build(),
      );
    });

    await this.outbox.flush();
    return this.auth.issueSessionForUser(user, meta);
  }

  async resend(actor: Actor, id: string): Promise<InvitationView> {
    this.assertCanInvite(actor);
    const organizationId = this.requireOrganizationId(actor);
    const invitation = await this.invitations.findById(id);

    if (invitation === null || invitation.organizationId !== organizationId) {
      throw new NotFoundError('Invitation', id);
    }

    const token = randomToken();
    invitation.reissue(
      { tokenHash: hashToken(token), ttlSeconds: this.config.invitationTtlSeconds },
      this.clock,
    );
    await this.invitations.save(invitation);

    const view = await this.toView(invitation);
    await this.sendInviteEmail(invitation.email, token, view.workspaces[0]?.name ?? 'the workspace');
    return view;
  }

  async revoke(actor: Actor, id: string): Promise<InvitationView> {
    this.assertCanInvite(actor);
    const organizationId = this.requireOrganizationId(actor);
    const invitation = await this.invitations.findById(id);

    if (invitation === null || invitation.organizationId !== organizationId) {
      throw new NotFoundError('Invitation', id);
    }

    invitation.revoke(this.clock);
    const invitee = invitation.createdUserId === null ? null : await this.users.findById(invitation.createdUserId);
    const scramble = invitee !== null && invitee.passwordHash === invitation.passwordHash
      ? await this.hasher.hash(randomToken())
      : null;
    await this.database.transaction(async (manager) => {
      await this.invitations.save(invitation, manager);
      if (invitee !== null && scramble !== null) {
        invitee.replacePasswordHash(scramble, this.clock);
        await this.users.save(invitee, manager);
      }
    });
    return this.toView(invitation);
  }

  private async requireByToken(token: string): Promise<Invitation> {
    const invitation = await this.invitations.findByTokenHash(hashToken(token));
    if (invitation === null) {
      throw new NotFoundError('Invitation');
    }

    return invitation;
  }

  private async requireAssignableRole(actor: Actor, roleId: string): Promise<Role> {
    const role = await this.roles.findById(roleId);
    if (role === null) {
      throw new NotFoundError('Role', roleId);
    }

    if (
      !role.isSystem &&
      role.organizationId !== actor.organizationId &&
      !actor.isSuper
    ) {
      throw new NotFoundError('Role', roleId);
    }

    if (ORG_ADMIN_SLUGS.has(role.slug) && !actor.isOrgAdmin && !actor.isSuper) {
      throw new AuthorizationError('ROLE_NOT_ASSIGNABLE', 'Only organization admins can invite someone as an admin');
    }

    return role;
  }

  private async requireWorkspaces(
    organizationId: string,
    workspaceIds: string[],
  ): Promise<Workspace[]> {
    const workspaces: Workspace[] = [];

    for (const id of workspaceIds) {
      const workspace = await this.workspaces.findById(id);
      if (workspace === null || workspace.organizationId !== organizationId) {
        throw new NotFoundError('Workspace', id);
      }

      workspaces.push(workspace);
    }

    return workspaces;
  }

  private async toView(invitation: Invitation): Promise<InvitationView> {
    const role = await this.roles.findById(invitation.roleId);
    const workspaces: Workspace[] = [];

    for (const id of invitation.workspaceIds) {
      const workspace = await this.workspaces.findById(id);
      if (workspace !== null) {
        workspaces.push(workspace);
      }
    }

    return { invitation, role, workspaces };
  }

  private async sendInviteEmail(
    to: string,
    token: string,
    workspaceName: string,
  ): Promise<void> {
    const acceptUrl = `${this.config.frontendUrl}/invite/${token}`;

    try {
      await this.mailer.send({
        to,
        subject: `You are invited to ${workspaceName} on Holqen`,
        text: [
          `You have a seat waiting in ${workspaceName}.`,
          `Open this link to accept and set your password:`,
          acceptUrl,
          `The link expires in ${Math.floor(this.config.invitationTtlSeconds / 86400)} days.`,
        ].join('\n'),
      });
    } catch (error) {
      if (error instanceof ExternalServiceError) {
        throw error;
      }

      this.logger.error(
        { err: error instanceof Error ? error.message : String(error), to },
        'invite mail failed',
      );
      throw new ExternalServiceError('MAIL_FAILED', 'Could not send the invitation');
    }
  }

  private assertCanInvite(actor: Actor): void {
    if (!actor.canInvite) {
      throw new AuthorizationError(
        'FORBIDDEN',
        'You do not have permission to invite people',
      );
    }
  }

  private requireOrganizationId(actor: Actor): string {
    if (actor.organizationId === null) {
      throw new DomainError(
        'ORGANIZATION_REQUIRED',
        'Create your organization before inviting people',
      );
    }

    return actor.organizationId;
  }
}

function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'Member';
  const cleaned = local.replace(/[._-]+/g, ' ').trim();
  return User.assertName(cleaned.length === 0 ? 'Member' : cleaned.slice(0, 80), 'firstName');
}
