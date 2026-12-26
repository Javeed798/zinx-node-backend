import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Lets more than one organization exist so development signups can each start their own company.
 * Other environments keep a single organization through the service-level guard in OrganizationService.
 */
export class MultiOrganizationDev1740000024300 implements MigrationInterface {
  name = 'MultiOrganizationDev1740000024300';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS core_organizations_one_alive_idx`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE UNIQUE INDEX core_organizations_one_alive_idx
        ON core_organizations ((true))
        WHERE deleted_at IS NULL
    `);
  }
}
