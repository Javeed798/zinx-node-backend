import type { Logger } from '../common/logger.js';
import type { NavSeeder } from './nav-seeder.js';
import type { PlatformOwnerSeeder } from './platform-owner-seeder.js';
import type { OptionSeeder } from './option-seeder.js';
import type { RoleSeeder } from './role-seeder.js';
import type { EmployeeLinkService } from '../services/people/employee-link.service.js';

export class PlatformBootstrap {
  constructor(
    private readonly logger: Logger,
    private readonly navSeeder: NavSeeder,
    private readonly roleSeeder: RoleSeeder,
    private readonly platformOwner: PlatformOwnerSeeder,
    private readonly options: OptionSeeder,
    private readonly employeeLinks: EmployeeLinkService | null = null,
    private readonly ensureBilling: (() => Promise<void>) | null = null,
  ) {}

  async ensure(): Promise<void> {
    try {
      await this.navSeeder.ensure();
      await this.roleSeeder.ensureSystemRoles();
      await this.roleSeeder.seedSpecialistGrants();
      await this.roleSeeder.backfillOrgAdmins();
      await this.options.ensure();
      await this.platformOwner.ensure();
      if (this.ensureBilling) await this.ensureBilling();
      if (this.employeeLinks !== null) {
        const linked = await this.employeeLinks.backfillMembers();
        if (linked > 0) this.logger.info({ linked }, 'members linked to employee records');
      }
      this.logger.info({}, 'platform catalog is ready');
    } catch (error) {
      this.logger.error(
        {
          err: error instanceof Error ? error.message : String(error),
          details: (error as { details?: unknown } | null)?.details ?? null,
          stack: error instanceof Error ? error.stack?.split('\n').slice(0, 6).join('\n') : undefined,
        },
        'platform catalog seed failed',
      );
    }
  }
}
