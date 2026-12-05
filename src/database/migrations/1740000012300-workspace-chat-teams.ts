import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceChatTeams1740000012300 implements MigrationInterface {
  name = 'WorkspaceChatTeams1740000012300';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE workspace_chat_channels
        ADD COLUMN IF NOT EXISTS team_id uuid REFERENCES wrk_teams(id) ON DELETE SET NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS workspace_chat_channels_team_idx
        ON workspace_chat_channels (team_id)
        WHERE team_id IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS workspace_chat_channels_team_idx`);
    await queryRunner.query(`ALTER TABLE workspace_chat_channels DROP COLUMN IF EXISTS team_id`);
  }
}
