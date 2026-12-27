import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Reach desks: PDF studio, webinars, status pages, academy, IT tickets,
 * uptime monitors, and lead channels.
 */
export class SuiteReach1740000028100 implements MigrationInterface {
  name = 'SuiteReach1740000028100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE wrk_pdf_docs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        slug text NOT NULL,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_pdf_docs_slug_idx ON wrk_pdf_docs (workspace_id, slug) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE wrk_pdf_pages (
        id uuid PRIMARY KEY,
        doc_id uuid NOT NULL REFERENCES wrk_pdf_docs(id),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        position int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_webinars (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        starts_at timestamptz NOT NULL,
        body text NOT NULL DEFAULT '',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_webinars_slug_idx ON crm_webinars (workspace_id, slug) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE crm_webinar_registrations (
        id uuid PRIMARY KEY,
        webinar_id uuid NOT NULL REFERENCES crm_webinars(id),
        name text NOT NULL,
        email text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_academy_courses (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        audience text NOT NULL DEFAULT 'customers',
        body text NOT NULL DEFAULT '',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_academy_courses_audience_check CHECK (audience IN ('customers','partners','staff'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_academy_courses_slug_idx ON crm_academy_courses (workspace_id, slug) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE crm_academy_enrollments (
        id uuid PRIMARY KEY,
        course_id uuid NOT NULL REFERENCES crm_academy_courses(id),
        name text NOT NULL,
        email text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_lead_channels (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        source text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        imported_count int NOT NULL DEFAULT 0,
        last_synced_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_lead_channels_source_check CHECK (source IN ('ads','social','marketplace','form','partner')),
        CONSTRAINT crm_lead_channels_status_check CHECK (status IN ('active','paused'))
      )
    `);

    await q(`
      CREATE TABLE svc_status_pages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        headline text NOT NULL DEFAULT 'All systems operational',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_status_pages_slug_idx ON svc_status_pages (workspace_id, slug) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE svc_status_incidents (
        id uuid PRIMARY KEY,
        page_id uuid NOT NULL REFERENCES svc_status_pages(id),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'investigating',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT svc_status_incidents_status_check CHECK (status IN ('investigating','identified','monitoring','resolved'))
      )
    `);

    await q(`
      CREATE TABLE svc_it_tickets (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        requester text NOT NULL,
        priority text NOT NULL DEFAULT 'normal',
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT svc_it_tickets_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT svc_it_tickets_status_check CHECK (status IN ('open','in_progress','resolved','closed'))
      )
    `);

    await q(`
      CREATE TABLE svc_uptime_monitors (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        target text NOT NULL,
        status text NOT NULL DEFAULT 'unknown',
        last_checked_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT svc_uptime_monitors_status_check CHECK (status IN ('unknown','up','down'))
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            wrk_pdf_docs, wrk_pdf_pages, crm_webinars, crm_webinar_registrations,
            crm_academy_courses, crm_academy_enrollments, crm_lead_channels,
            svc_status_pages, svc_status_incidents, svc_it_tickets, svc_uptime_monitors
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS svc_uptime_monitors`);
    await q(`DROP TABLE IF EXISTS svc_it_tickets`);
    await q(`DROP TABLE IF EXISTS svc_status_incidents`);
    await q(`DROP TABLE IF EXISTS svc_status_pages`);
    await q(`DROP TABLE IF EXISTS crm_lead_channels`);
    await q(`DROP TABLE IF EXISTS crm_academy_enrollments`);
    await q(`DROP TABLE IF EXISTS crm_academy_courses`);
    await q(`DROP TABLE IF EXISTS crm_webinar_registrations`);
    await q(`DROP TABLE IF EXISTS crm_webinars`);
    await q(`DROP TABLE IF EXISTS wrk_pdf_pages`);
    await q(`DROP TABLE IF EXISTS wrk_pdf_docs`);
  }
}
