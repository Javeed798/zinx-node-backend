import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationPlatform1740000022700 implements MigrationInterface {
  name = 'AutomationPlatform1740000022700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_variables (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        key           text NOT NULL,
        value         text NOT NULL DEFAULT '',
        is_secret     boolean NOT NULL DEFAULT false,
        description   text,
        created_by    uuid REFERENCES core_users(id),
        updated_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_variables_key_unique UNIQUE (workspace_id, key)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_kv_store (
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        namespace     text NOT NULL,
        key           text NOT NULL,
        value         jsonb,
        expires_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace_id, namespace, key)
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_kv_store_expires_idx
        ON automation_kv_store (expires_at) WHERE expires_at IS NOT NULL
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_audit_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        actor_id      uuid REFERENCES core_users(id),
        action        text NOT NULL,
        entity_type   text NOT NULL,
        entity_id     uuid,
        entity_name   text,
        details       jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_audit_events_ws_idx
        ON automation_audit_events (workspace_id, created_at DESC)
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_executions_ws_started_idx
        ON automation_executions (workspace_id, started_at DESC)
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE
            ON automation_variables, automation_kv_store, automation_audit_events TO zinx_app;
        END IF;
      END $$`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS automation_executions_ws_started_idx`);
    await q(`DROP TABLE IF EXISTS automation_audit_events`);
    await q(`DROP TABLE IF EXISTS automation_kv_store`);
    await q(`DROP TABLE IF EXISTS automation_variables`);
  }
}
