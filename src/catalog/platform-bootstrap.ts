import type { Logger } from '../common/logger.js';
import type { NavSeeder } from './nav-seeder.js';
import type { PlatformOwnerSeeder } from './platform-owner-seeder.js';
import type { OptionSeeder } from './option-seeder.js';
import type { RoleSeeder } from './role-seeder.js';

export class PlatformBootstrap {
  constructor(
    private readonly logger: Logger,
    private readonly navSeeder: NavSeeder,
    private readonly roleSeeder: RoleSeeder,
    private readonly platformOwner: PlatformOwnerSeeder,
    private readonly options: OptionSeeder,
  ) {}

  async ensure(): Promise<void> {
    try {
      await this.navSeeder.ensure();
      await this.roleSeeder.ensureSystemRoles();
      await this.roleSeeder.seedSpecialistGrants();
      await this.roleSeeder.backfillOrgAdmins();
      await this.options.ensure();
      await this.platformOwner.ensure();
      this.logger.info({}, 'platform catalog is ready');
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'platform catalog seed failed',
      );
    }
  }
}
