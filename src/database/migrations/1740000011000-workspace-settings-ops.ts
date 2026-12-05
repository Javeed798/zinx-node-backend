import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceSettingsOps1740000011000 implements MigrationInterface {
  name = 'WorkspaceSettingsOps1740000011000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE core_workspace_export_jobs (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        requested_by  uuid NOT NULL REFERENCES core_users(id),
        scope         text NOT NULL,
        status        text NOT NULL DEFAULT 'queued',
        error         text,
        row_count     int,
        payload       jsonb,
        created_at    timestamptz NOT NULL DEFAULT now(),
        completed_at  timestamptz,
        CONSTRAINT core_workspace_export_jobs_scope_check
          CHECK (scope IN ('full', 'projects', 'people', 'settings')),
        CONSTRAINT core_workspace_export_jobs_status_check
          CHECK (status IN ('queued', 'running', 'completed', 'failed'))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_workspace_export_jobs_ws_idx
        ON core_workspace_export_jobs (workspace_id, created_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE core_workspace_api_keys (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        name          text NOT NULL,
        prefix        text NOT NULL,
        secret_hash   text NOT NULL,
        scopes        text[] NOT NULL DEFAULT '{}',
        last_used_at  timestamptz,
        expires_at    timestamptz,
        revoked_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_workspace_api_keys_prefix_idx
        ON core_workspace_api_keys (prefix)
        WHERE revoked_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_workspace_custom_fields (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        entity        text NOT NULL,
        key           text NOT NULL,
        label         text NOT NULL,
        field_type    text NOT NULL,
        required      boolean NOT NULL DEFAULT false,
        options       jsonb NOT NULL DEFAULT '[]'::jsonb,
        position      int NOT NULL DEFAULT 0,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_workspace_custom_fields_entity_check
          CHECK (entity IN ('task', 'project', 'employee')),
        CONSTRAINT core_workspace_custom_fields_type_check
          CHECK (field_type IN ('text', 'number', 'date', 'select', 'boolean', 'url'))
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_workspace_custom_fields_key_idx
        ON core_workspace_custom_fields (workspace_id, entity, key)
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_workspace_export_jobs TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_workspace_api_keys TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_workspace_custom_fields TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspace_custom_fields`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspace_api_keys`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspace_export_jobs`);
  }
}
