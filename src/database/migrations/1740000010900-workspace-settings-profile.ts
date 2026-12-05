import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceSettingsProfile1740000010900 implements MigrationInterface {
  name = 'WorkspaceSettingsProfile1740000010900';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_workspaces
        ADD COLUMN settings_profile jsonb NOT NULL DEFAULT '{}'::jsonb
    `);

    await queryRunner.query(`
      CREATE TABLE core_workspace_activity (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        actor_id     uuid REFERENCES core_users(id),
        action       text NOT NULL,
        summary      text NOT NULL,
        metadata     jsonb,
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_workspace_activity_workspace_idx
        ON core_workspace_activity (workspace_id, created_at DESC)
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_workspace_activity TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspace_activity`);
    await queryRunner.query(`
      ALTER TABLE core_workspaces DROP COLUMN IF EXISTS settings_profile
    `);
  }
}
