import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PlatformRoles1740000004000 implements MigrationInterface {
  name = 'PlatformRoles1740000004000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS core_roles_system_slug_alive_idx`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_global_slug_alive_idx
        ON core_roles (slug)
        WHERE deleted_at IS NULL AND organization_id IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS core_roles_global_slug_alive_idx`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_system_slug_alive_idx
        ON core_roles (slug)
        WHERE deleted_at IS NULL AND is_system = true
    `);
  }
}
