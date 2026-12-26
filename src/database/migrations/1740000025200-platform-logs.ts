import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PlatformLogs1740000025200 implements MigrationInterface {
  name = 'PlatformLogs1740000025200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE IF NOT EXISTS core_audit_logs (
        id uuid PRIMARY KEY,
        organization_id uuid REFERENCES core_organizations(id) ON DELETE SET NULL,
        workspace_id uuid REFERENCES core_workspaces(id) ON DELETE SET NULL,
        actor_id uuid,
        action text NOT NULL,
        summary text NOT NULL,
        method text,
        path text,
        status integer,
        ip text,
        user_agent text,
        request_id text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS core_audit_logs_ws_idx ON core_audit_logs (workspace_id, created_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS core_audit_logs_org_idx ON core_audit_logs (organization_id, created_at DESC)`);
    await q(`
      CREATE TRIGGER core_audit_logs_immutable
      BEFORE UPDATE OR DELETE ON core_audit_logs
      FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS core_server_logs (
        id uuid PRIMARY KEY,
        organization_id uuid REFERENCES core_organizations(id) ON DELETE SET NULL,
        workspace_id uuid REFERENCES core_workspaces(id) ON DELETE SET NULL,
        actor_id uuid,
        level text NOT NULL DEFAULT 'info',
        source text NOT NULL DEFAULT 'http',
        method text,
        path text,
        status integer,
        duration_ms integer,
        request_id text,
        ip text,
        message text NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_server_logs_level_check CHECK (level IN ('info', 'warn', 'error')),
        CONSTRAINT core_server_logs_source_check CHECK (source IN ('http', 'app', 'job'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS core_server_logs_ws_idx ON core_server_logs (workspace_id, created_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS core_server_logs_org_idx ON core_server_logs (organization_id, created_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS core_server_logs_level_idx ON core_server_logs (workspace_id, level, created_at DESC)`);

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT ON TABLE core_audit_logs TO zinx_app;
          GRANT SELECT, INSERT, DELETE ON TABLE core_server_logs TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TRIGGER IF EXISTS core_audit_logs_immutable ON core_audit_logs`);
    await q(`DROP TABLE IF EXISTS core_server_logs`);
    await q(`DROP TABLE IF EXISTS core_audit_logs`);
  }
}
