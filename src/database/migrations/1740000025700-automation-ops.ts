import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Automations operations wave: environments, webhook guards, dead letter,
 * alerts, snippets, custom connectors, pin data, comments, API/MCP keys,
 * publish gates and workspace reliability settings.
 */
export class AutomationOps1740000025700 implements MigrationInterface {
  name = 'AutomationOps1740000025700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_ops_settings (
        workspace_id              uuid PRIMARY KEY REFERENCES core_workspaces(id),
        redact_keys               text[] NOT NULL DEFAULT ARRAY['password','token','secret','authorization','apiKey','api_key'],
        require_publish_approval  boolean NOT NULL DEFAULT false,
        use_production_graph      boolean NOT NULL DEFAULT false,
        max_concurrent_runs       integer NOT NULL DEFAULT 25,
        sla_minutes               integer NOT NULL DEFAULT 15,
        updated_by                uuid REFERENCES core_users(id),
        updated_at                timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_ops_settings_concurrency_check CHECK (max_concurrent_runs BETWEEN 1 AND 500),
        CONSTRAINT automation_ops_settings_sla_check CHECK (sla_minutes BETWEEN 1 AND 1440)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_environments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        slug          text NOT NULL,
        name          text NOT NULL,
        is_production boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_environments_slug_unique UNIQUE (workspace_id, slug)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_deployments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        environment_id  uuid NOT NULL REFERENCES automation_environments(id) ON DELETE CASCADE,
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        version_id      uuid REFERENCES automation_workflow_versions(id),
        graph           jsonb NOT NULL,
        settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
        comment         text,
        deployed_by     uuid REFERENCES core_users(id),
        deployed_at     timestamptz NOT NULL DEFAULT now(),
        rolled_back_at  timestamptz
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_deployments_live_idx
        ON automation_deployments (workspace_id, environment_id, workflow_id, deployed_at DESC)
        WHERE rolled_back_at IS NULL
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_webhook_guards (
        workflow_id         uuid PRIMARY KEY REFERENCES automation_workflows(id) ON DELETE CASCADE,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        hmac_secret         text,
        header_name         text,
        header_value        text,
        ip_allowlist        text[] NOT NULL DEFAULT '{}',
        require_idempotency boolean NOT NULL DEFAULT false,
        updated_at          timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_webhook_receipts (
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        idempotency_key text NOT NULL,
        execution_id  uuid,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace_id, workflow_id, idempotency_key)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_dead_letters (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        execution_id  uuid NOT NULL REFERENCES automation_executions(id) ON DELETE CASCADE,
        failed_node_id text,
        error_message text,
        status        text NOT NULL DEFAULT 'open',
        created_at    timestamptz NOT NULL DEFAULT now(),
        resolved_at   timestamptz,
        resolved_by   uuid REFERENCES core_users(id),
        CONSTRAINT automation_dead_letters_status_check CHECK (status IN ('open','replayed','dismissed')),
        CONSTRAINT automation_dead_letters_execution_unique UNIQUE (execution_id)
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_dead_letters_open_idx
        ON automation_dead_letters (workspace_id, created_at DESC) WHERE status = 'open'
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_alert_policies (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid REFERENCES automation_workflows(id) ON DELETE CASCADE,
        name          text NOT NULL,
        on_failure    boolean NOT NULL DEFAULT true,
        sla_minutes   integer,
        notify_email  text,
        slack_webhook text,
        enabled       boolean NOT NULL DEFAULT true,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_alert_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        policy_id     uuid REFERENCES automation_alert_policies(id) ON DELETE SET NULL,
        workflow_id   uuid,
        execution_id  uuid,
        kind          text NOT NULL,
        message       text NOT NULL,
        delivered     boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_alert_events_ws_idx
        ON automation_alert_events (workspace_id, created_at DESC)
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_snippets (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        description   text,
        graph         jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_custom_connectors (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        base_url      text NOT NULL,
        auth_kind     text NOT NULL DEFAULT 'none',
        credential_id uuid REFERENCES automation_credentials(id),
        operations    jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT automation_custom_connectors_auth_check CHECK (auth_kind IN ('none','bearer','header','basic'))
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_pin_data (
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        node_id       text NOT NULL,
        payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by    uuid REFERENCES core_users(id),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workflow_id, node_id)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_comments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        node_id       text,
        body          text NOT NULL,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE INDEX IF NOT EXISTS automation_comments_workflow_idx
        ON automation_comments (workspace_id, workflow_id, created_at DESC)
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_api_keys (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        token_hash    text NOT NULL,
        token_prefix  text NOT NULL,
        scopes        text[] NOT NULL DEFAULT ARRAY['invoke','mcp'],
        last_used_at  timestamptz,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at    timestamptz,
        CONSTRAINT automation_api_keys_hash_unique UNIQUE (token_hash)
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS automation_publish_requests (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        status        text NOT NULL DEFAULT 'pending',
        comment       text,
        requested_by  uuid REFERENCES core_users(id),
        decided_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        decided_at    timestamptz,
        CONSTRAINT automation_publish_requests_status_check CHECK (status IN ('pending','approved','rejected'))
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            automation_ops_settings, automation_environments, automation_deployments,
            automation_webhook_guards, automation_webhook_receipts, automation_dead_letters,
            automation_alert_policies, automation_alert_events, automation_snippets,
            automation_custom_connectors, automation_pin_data, automation_comments,
            automation_api_keys, automation_publish_requests
          TO zinx_app;
        END IF;
      END $$`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS automation_publish_requests`);
    await q(`DROP TABLE IF EXISTS automation_api_keys`);
    await q(`DROP TABLE IF EXISTS automation_comments`);
    await q(`DROP TABLE IF EXISTS automation_pin_data`);
    await q(`DROP TABLE IF EXISTS automation_custom_connectors`);
    await q(`DROP TABLE IF EXISTS automation_snippets`);
    await q(`DROP TABLE IF EXISTS automation_alert_events`);
    await q(`DROP TABLE IF EXISTS automation_alert_policies`);
    await q(`DROP TABLE IF EXISTS automation_dead_letters`);
    await q(`DROP TABLE IF EXISTS automation_webhook_receipts`);
    await q(`DROP TABLE IF EXISTS automation_webhook_guards`);
    await q(`DROP TABLE IF EXISTS automation_deployments`);
    await q(`DROP TABLE IF EXISTS automation_environments`);
    await q(`DROP TABLE IF EXISTS automation_ops_settings`);
  }
}
