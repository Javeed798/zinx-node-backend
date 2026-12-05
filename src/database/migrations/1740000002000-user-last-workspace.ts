import type { MigrationInterface, QueryRunner } from 'typeorm';

export class UserLastWorkspace1740000002000 implements MigrationInterface {
  name = 'UserLastWorkspace1740000002000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_users
        ADD COLUMN last_workspace_id uuid REFERENCES core_workspaces(id) ON DELETE SET NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_users
        DROP COLUMN last_workspace_id
    `);
  }
}
