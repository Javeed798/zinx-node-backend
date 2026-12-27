import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Automations scale wave: evaluations, run queue, wait/resume tokens,
 * OAuth credential support fields, and async run policy.
 */
export class AutomationScale1740000026100 implements MigrationInterface {
  name = 'AutomationScale1740000026100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE automation_ops_settings
        ADD COLUMN IF NOT EXISTS async_runs boolean NOT NULL DEFAULT false
    `);

    await q(`
      ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check
    `);
    await q(`
      ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
        CHECK (status IN ('running','waiting','success','error','cancelled','queued'))
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_eval_datasets (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        name          text NOT NULL,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_eval_cases (
        id            uuid PRIMARY KEY,
        dataset_id    uuid NOT NULL REFERENCES automation_eval_datasets(id) ON DELETE CASCADE,
        name          text NOT NULL,
        trigger_data  jsonb NOT NULL DEFAULT '{}'::jsonb,
        expected      jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_eval_runs (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        dataset_id    uuid NOT NULL REFERENCES automation_eval_datasets(id) ON DELETE CASCADE,
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        status        text NOT NULL DEFAULT 'running',
        passed        integer NOT NULL DEFAULT 0,
        failed        integer NOT NULL DEFAULT 0,
        results       jsonb NOT NULL DEFAULT '[]'::jsonb,
        started_by    uuid REFERENCES core_users(id),
        started_at    timestamptz NOT NULL DEFAULT now(),
        finished_at   timestamptz,
        CONSTRAINT automation_eval_runs_status_check CHECK (status IN ('running','success','error'))
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_run_jobs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        execution_id    uuid NOT NULL REFERENCES automation_executions(id) ON DELETE CASCADE,
        status          text NOT NULL DEFAULT 'queued',
        attempts        integer NOT NULL DEFAULT 0,
        last_error      text,
        claimed_at      timestamptz,
        finished_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_run_jobs_status_check CHECK (status IN ('queued','running','success','error','cancelled'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS automation_run_jobs_queued_idx ON automation_run_jobs (status, created_at) WHERE status = 'queued'`);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_wait_tokens (
        token_hash    text PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        execution_id  uuid NOT NULL REFERENCES automation_executions(id) ON DELETE CASCADE,
        node_id       text NOT NULL,
        expires_at    timestamptz NOT NULL,
        consumed_at   timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            automation_eval_datasets, automation_eval_cases, automation_eval_runs,
            automation_run_jobs, automation_wait_tokens
          TO zinx_app;
        END IF;
      END $$`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS automation_wait_tokens`);
    await q(`DROP TABLE IF EXISTS automation_run_jobs`);
    await q(`DROP TABLE IF EXISTS automation_eval_runs`);
    await q(`DROP TABLE IF EXISTS automation_eval_cases`);
    await q(`DROP TABLE IF EXISTS automation_eval_datasets`);
    await q(`ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check`);
    await q(`
      ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
        CHECK (status IN ('running','waiting','success','error','cancelled'))
    `);
    await q(`ALTER TABLE automation_ops_settings DROP COLUMN IF EXISTS async_runs`);
  }
}
