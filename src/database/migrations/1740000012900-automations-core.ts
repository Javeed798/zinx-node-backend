import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationsCore1740000012900 implements MigrationInterface {
  name = 'AutomationsCore1740000012900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE automation_workflows (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        description     text,
        status          text NOT NULL DEFAULT 'draft',
        graph           jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
        settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by      uuid REFERENCES core_users(id),
        updated_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT automation_workflows_status_check CHECK (status IN ('draft','active','archived'))
      )
    `);

    await q(`
      CREATE TABLE automation_executions (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id),
        status          text NOT NULL DEFAULT 'running',
        mode            text NOT NULL DEFAULT 'manual',
        started_at      timestamptz NOT NULL DEFAULT now(),
        finished_at     timestamptz,
        trigger_data    jsonb,
        run_data        jsonb NOT NULL DEFAULT '{}'::jsonb,
        error_message   text,
        started_by      uuid REFERENCES core_users(id),
        CONSTRAINT automation_executions_status_check CHECK (status IN ('running','success','error','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE automation_credentials (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        type            text NOT NULL DEFAULT 'generic',
        data            jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`CREATE INDEX automation_workflows_workspace_idx ON automation_workflows (workspace_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX automation_executions_workflow_idx ON automation_executions (workflow_id, started_at DESC)`);
    await q(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON automation_workflows, automation_executions, automation_credentials TO zinx_app`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS automation_credentials`);
    await queryRunner.query(`DROP TABLE IF EXISTS automation_executions`);
    await queryRunner.query(`DROP TABLE IF EXISTS automation_workflows`);
  }
}
