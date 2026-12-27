import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Studio desks: custom apps, data prep, process studio, on-call,
 * quality reviews, SMS drafts, and mail delivery logs.
 */
export class SuiteStudio1740000028200 implements MigrationInterface {
  name = 'SuiteStudio1740000028200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE wrk_apps (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        body text NOT NULL DEFAULT '',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_apps_slug_idx ON wrk_apps (workspace_id, slug) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE wrk_app_fields (
        id uuid PRIMARY KEY,
        app_id uuid NOT NULL REFERENCES wrk_apps(id),
        label text NOT NULL,
        kind text NOT NULL DEFAULT 'text',
        required boolean NOT NULL DEFAULT false,
        position int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE wrk_app_submissions (
        id uuid PRIMARY KEY,
        app_id uuid NOT NULL REFERENCES wrk_apps(id),
        name text NOT NULL,
        email text NOT NULL,
        answers jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_mail_deliveries (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        recipient text NOT NULL,
        subject text NOT NULL,
        status text NOT NULL DEFAULT 'queued',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_sms_messages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        body text NOT NULL DEFAULT '',
        audience text NOT NULL DEFAULT 'leads',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE ins_prep_jobs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        source text NOT NULL DEFAULT 'csv',
        rows_in int NOT NULL DEFAULT 0,
        rows_out int NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE aut_processes (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE aut_process_stages (
        id uuid PRIMARY KEY,
        process_id uuid NOT NULL REFERENCES aut_processes(id),
        name text NOT NULL,
        position int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE aut_process_cases (
        id uuid PRIMARY KEY,
        process_id uuid NOT NULL REFERENCES aut_processes(id),
        title text NOT NULL,
        current_stage_id uuid REFERENCES aut_process_stages(id),
        status text NOT NULL DEFAULT 'open',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE svc_oncall_rotations (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        owner text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE svc_oncall_pages (
        id uuid PRIMARY KEY,
        rotation_id uuid NOT NULL REFERENCES svc_oncall_rotations(id),
        summary text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE svc_quality_reviews (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        ticket_ref text NOT NULL,
        reviewer text NOT NULL,
        score int NOT NULL DEFAULT 3,
        notes text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            wrk_apps, wrk_app_fields, wrk_app_submissions, wrk_mail_deliveries,
            crm_sms_messages, ins_prep_jobs, aut_processes, aut_process_stages, aut_process_cases,
            svc_oncall_rotations, svc_oncall_pages, svc_quality_reviews
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS svc_quality_reviews`);
    await q(`DROP TABLE IF EXISTS svc_oncall_pages`);
    await q(`DROP TABLE IF EXISTS svc_oncall_rotations`);
    await q(`DROP TABLE IF EXISTS aut_process_cases`);
    await q(`DROP TABLE IF EXISTS aut_process_stages`);
    await q(`DROP TABLE IF EXISTS aut_processes`);
    await q(`DROP TABLE IF EXISTS ins_prep_jobs`);
    await q(`DROP TABLE IF EXISTS crm_sms_messages`);
    await q(`DROP TABLE IF EXISTS wrk_mail_deliveries`);
    await q(`DROP TABLE IF EXISTS wrk_app_submissions`);
    await q(`DROP TABLE IF EXISTS wrk_app_fields`);
    await q(`DROP TABLE IF EXISTS wrk_apps`);
  }
}
