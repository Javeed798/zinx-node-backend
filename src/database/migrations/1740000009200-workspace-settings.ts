import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceSettings1740000009200 implements MigrationInterface {
  name = 'WorkspaceSettings1740000009200';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE core_workspaces ADD COLUMN description text`);
    await queryRunner.query(`ALTER TABLE core_workspaces ADD COLUMN industry text`);
    await queryRunner.query(`ALTER TABLE core_workspaces ADD COLUMN company_size text`);
    await queryRunner.query(`
      ALTER TABLE core_workspaces
        ADD COLUMN preferences jsonb NOT NULL DEFAULT '{
          "inviteMembers": false,
          "guestAccess": false,
          "welcomeTips": true,
          "discoverable": false,
          "emailNotifications": true,
          "autosaveDocs": true
        }'::jsonb
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_workspaces
        DROP COLUMN IF EXISTS preferences,
        DROP COLUMN IF EXISTS company_size,
        DROP COLUMN IF EXISTS industry,
        DROP COLUMN IF EXISTS description
    `);
  }
}
