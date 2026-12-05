import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationFormsDataTables1740000013400 implements MigrationInterface {
  name = 'AutomationFormsDataTables1740000013400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS form_token text`);
    await q(
      `CREATE UNIQUE INDEX IF NOT EXISTS automation_workflows_form_token_idx ON automation_workflows (form_token) WHERE form_token IS NOT NULL`,
    );

    await q(`
      CREATE TABLE automation_data_tables (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT automation_data_tables_name_unique UNIQUE (workspace_id, name)
      )
    `);

    await q(`
      CREATE TABLE automation_data_rows (
        id              uuid PRIMARY KEY,
        table_id        uuid NOT NULL REFERENCES automation_data_tables(id) ON DELETE CASCADE,
        data            jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`CREATE INDEX automation_data_tables_workspace_idx ON automation_data_tables (workspace_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX automation_data_rows_table_idx ON automation_data_rows (table_id, created_at DESC)`);
    await q(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON automation_data_tables, automation_data_rows TO zinx_app`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS automation_data_rows`);
    await queryRunner.query(`DROP TABLE IF EXISTS automation_data_tables`);
    await queryRunner.query(`DROP INDEX IF EXISTS automation_workflows_form_token_idx`);
    await queryRunner.query(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS form_token`);
  }
}
