import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmAssistant1740000026700 implements MigrationInterface {
  name = 'CrmAssistant1740000026700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_assistant_asks (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        user_id         uuid NOT NULL REFERENCES core_users(id),
        question        text NOT NULL,
        intent          text NOT NULL,
        answer          text NOT NULL,
        citations       jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX crm_assistant_asks_list_idx ON crm_assistant_asks (workspace_id, created_at DESC)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON crm_assistant_asks TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_assistant_asks`);
  }
}
