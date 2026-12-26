import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationPhase1VersioningFoldersTags1740000013600 implements MigrationInterface {
  name = 'AutomationPhase1VersioningFoldersTags1740000013600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // 1. Workflow folders
    await q(`
      CREATE TABLE automation_workflow_folders (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        parent_id       uuid REFERENCES automation_workflow_folders(id),
        sort_order      int NOT NULL DEFAULT 0,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);
    await q(`
      CREATE INDEX automation_workflow_folders_workspace_idx
        ON automation_workflow_folders (workspace_id) WHERE deleted_at IS NULL
    `);

    // 2. Workflow tags
    await q(`
      CREATE TABLE automation_workflow_tags (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        color           text NOT NULL DEFAULT '#6366f1',
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_workflow_tags_unique UNIQUE (workspace_id, name)
      )
    `);

    // Join table: workflow ↔ tag (many-to-many)
    await q(`
      CREATE TABLE automation_workflow_tag_links (
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        tag_id          uuid NOT NULL REFERENCES automation_workflow_tags(id) ON DELETE CASCADE,
        PRIMARY KEY (workflow_id, tag_id)
      )
    `);
    await q(`CREATE INDEX automation_workflow_tag_links_tag_idx ON automation_workflow_tag_links (tag_id)`);

    // 3. Workflow versions (immutable published snapshots)
    await q(`
      CREATE TABLE automation_workflow_versions (
        id              uuid PRIMARY KEY,
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        version_number  int NOT NULL,
        graph           jsonb NOT NULL,
        settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
        variables       jsonb NOT NULL DEFAULT '{}'::jsonb,
        checksum        text,
        comment         text,
        published_at    timestamptz NOT NULL DEFAULT now(),
        created_by      uuid REFERENCES core_users(id),
        CONSTRAINT automation_workflow_versions_unique UNIQUE (workflow_id, version_number)
      )
    `);
    await q(`
      CREATE INDEX automation_workflow_versions_workflow_idx
        ON automation_workflow_versions (workflow_id, version_number DESC)
    `);

    // 4. Add folder_id, execution counters, and active_version_id to workflows
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS folder_id uuid REFERENCES automation_workflow_folders(id)`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS active_version_id uuid REFERENCES automation_workflow_versions(id)`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS execution_count int NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS success_count int NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS error_count int NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS last_executed_at timestamptz`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS last_execution_status text`);

    // 5. Relax execution status constraint to include 'waiting'
    await q(`ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check`);
    await q(`ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
      CHECK (status IN ('running','success','error','cancelled','waiting','queued','paused','retrying','timed_out'))`);

    // 6. Add duration + retry_of to executions
    await q(`ALTER TABLE automation_executions ADD COLUMN IF NOT EXISTS duration_ms bigint`);
    await q(`ALTER TABLE automation_executions ADD COLUMN IF NOT EXISTS retry_of uuid REFERENCES automation_executions(id)`);
    await q(`ALTER TABLE automation_executions ADD COLUMN IF NOT EXISTS version_id uuid REFERENCES automation_workflow_versions(id)`);

    // 7. Text search index on workflow name for search
    await q(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await q(`CREATE INDEX automation_workflows_name_trgm_idx ON automation_workflows USING gin (lower(name) gin_trgm_ops)`);

    // 8. Grant permissions
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON automation_workflow_folders, automation_workflow_tags, automation_workflow_tag_links, automation_workflow_versions TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`DROP INDEX IF EXISTS automation_workflows_name_trgm_idx`);

    await q(`ALTER TABLE automation_executions DROP COLUMN IF EXISTS version_id`);
    await q(`ALTER TABLE automation_executions DROP COLUMN IF EXISTS retry_of`);
    await q(`ALTER TABLE automation_executions DROP COLUMN IF EXISTS duration_ms`);

    await q(`ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check`);
    await q(`ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
      CHECK (status IN ('running','success','error','cancelled','waiting'))`);

    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS last_execution_status`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS last_executed_at`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS error_count`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS success_count`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS execution_count`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS active_version_id`);
    await q(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS folder_id`);

    await q(`DROP TABLE IF EXISTS automation_workflow_versions`);
    await q(`DROP TABLE IF EXISTS automation_workflow_tag_links`);
    await q(`DROP TABLE IF EXISTS automation_workflow_tags`);
    await q(`DROP TABLE IF EXISTS automation_workflow_folders`);
  }
}
