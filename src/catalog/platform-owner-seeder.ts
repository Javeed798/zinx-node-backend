import type { Clock } from '../common/clock.js';
import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { Database } from '../database/database.js';
import { Member } from '../entities/member.js';
import { Organization } from '../entities/organization.js';
import { User } from '../entities/user.js';
import { Workspace } from '../entities/workspace.js';
import { ConflictError } from '../errors/conflict-error.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import type { MemberRepository } from '../repositories/member.repository.js';
import type { OrganizationRepository } from '../repositories/organization.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { WorkspaceRepository } from '../repositories/workspace.repository.js';
import type { RoleSeeder } from './role-seeder.js';

export class PlatformOwnerSeeder {
  constructor(
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly database: Database,
    private readonly hasher: PasswordHasher,
    private readonly users: UserRepository,
    private readonly organizations: OrganizationRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly members: MemberRepository,
    private readonly roleSeeder: RoleSeeder,
  ) {}

  async ensure(): Promise<void> {
    const email = this.config.platformOwnerEmail;
    const password = this.config.platformOwnerPassword;

    if (email === undefined || password === undefined) {
      this.logger.warn(
        {},
        'PLATFORM_OWNER_EMAIL / PLATFORM_OWNER_PASSWORD are not set — skipping product owner seed',
      );
      return;
    }

    User.assertPassword(password);
    const normalised = User.assertEmail(email);
    const existing = await this.users.findByEmail(normalised);

    if (existing !== null) {
      await this.adoptExisting(existing);
      return;
    }

    const passwordHash = await this.hasher.hash(password);
    const user = User.register(
      {
        email: normalised,
        passwordHash,
        firstName: this.config.platformOwnerFirstName,
        lastName: this.config.platformOwnerLastName,
      },
      this.clock,
    );
    user.markEmailVerified(this.clock);
    user.markPlatformOwner(this.clock);

    const livingOrganization = await this.organizations.findAlive();

    try {
    await this.database.transaction(async (manager) => {
      await this.users.save(user, manager);

      if (livingOrganization === null) {
        const organization = Organization.create(
          {
            name: 'Holqen',
            type: 'company',
            memberCount: 1,
            ownerUserId: user.id,
            timezone: 'UTC',
          },
          this.clock,
        );
        await this.organizations.save(organization, manager);
        user.attachOrganization(organization.id, this.clock);
        await this.users.save(user, manager);
        const workspace = Workspace.create(
          {
            organizationId: organization.id,
            name: 'Platform',
            slug: 'platform',
            timezone: 'UTC',
          },
          this.clock,
        );
        await this.workspaces.save(workspace, manager);
        user.setLastWorkspaceId(workspace.id, this.clock);
        await this.users.save(user, manager);
        await this.members.save(
          Member.grant(
            {
              workspaceId: workspace.id,
              userId: user.id,
              role: 'admin',
              seatType: 'full',
            },
            this.clock,
          ),
          manager,
        );
      } else {
        user.attachOrganization(livingOrganization.id, this.clock);
        await this.users.save(user, manager);
        const workspace = await this.workspaces.findFirstInOrganization(
          livingOrganization.id,
        );
        if (workspace !== null) {
          user.setLastWorkspaceId(workspace.id, this.clock);
          await this.users.save(user, manager);
          await this.members.save(
            Member.grant(
              {
                workspaceId: workspace.id,
                userId: user.id,
                role: 'admin',
                seatType: 'full',
              },
              this.clock,
            ),
            manager,
          );
        }
      }

      await this.roleSeeder.assignAllSystemRoles(user.id, manager);
    });

    } catch (error) {
      if (error instanceof ConflictError && error.code === 'EMAIL_TAKEN') {
        const created = await this.users.findByEmail(normalised);
        if (created !== null) {
          await this.adoptExisting(created);
          return;
        }
      }

      throw error;
    }

    this.logger.info({ email: normalised }, 'product owner account created');
  }

  private async adoptExisting(existing: User): Promise<void> {
    if (!existing.isPlatformOwner) {
      existing.markPlatformOwner(this.clock);
      await this.users.save(existing);
    }

    await this.roleSeeder.assignAllSystemRoles(existing.id);
    this.logger.info({ email: existing.email }, 'product owner is ready');
  }
}
