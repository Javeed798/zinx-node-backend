import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkFlow1740000025600 implements MigrationInterface {
  name = 'WorkFlow1740000025600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE prj_git_hooks (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        token        text NOT NULL,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_git_hooks_workspace_unique UNIQUE (workspace_id),
        CONSTRAINT prj_git_hooks_token_unique UNIQUE (token)
      )
    `);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON prj_git_hooks TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_git_hooks`);
  }
}
