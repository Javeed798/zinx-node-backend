import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Suite channel desks: social, events, page analytics, legal CLM,
 * mailbox, video rooms, tables, voice, remote assist, learning assessments,
 * certificates, contingent staffing, and usage billing.
 */
export class SuiteChannels1740000027600 implements MigrationInterface {
  name = 'SuiteChannels1740000027600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_social_channels (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        network text NOT NULL,
        handle text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_social_channels_network_check CHECK (network IN ('linkedin','x','facebook','instagram','youtube'))
      )
    `);
    await q(`CREATE INDEX crm_social_channels_ws_idx ON crm_social_channels (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_social_posts (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        channel_id uuid NOT NULL REFERENCES crm_social_channels(id),
        body text NOT NULL,
        status text NOT NULL DEFAULT 'draft',
        scheduled_at timestamptz,
        published_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_social_posts_status_check CHECK (status IN ('draft','scheduled','published','failed'))
      )
    `);
    await q(`CREATE INDEX crm_social_posts_ws_idx ON crm_social_posts (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_events (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        kind text NOT NULL DEFAULT 'event',
        starts_at timestamptz NOT NULL,
        ends_at timestamptz,
        venue text,
        description text,
        capacity integer,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_events_kind_check CHECK (kind IN ('event','webinar'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_events_slug_idx ON crm_events (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_event_registrations (
        id uuid PRIMARY KEY,
        event_id uuid NOT NULL REFERENCES crm_events(id) ON DELETE CASCADE,
        name text NOT NULL,
        email text NOT NULL,
        status text NOT NULL DEFAULT 'registered',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_event_registrations_status_check CHECK (status IN ('registered','attended','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_event_registrations_email_idx ON crm_event_registrations (event_id, lower(email))`);

    await q(`
      CREATE TABLE crm_page_hits (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        page_id uuid NOT NULL REFERENCES crm_landing_pages(id) ON DELETE CASCADE,
        path text NOT NULL,
        referrer text,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX crm_page_hits_page_idx ON crm_page_hits (page_id, created_at DESC)`);

    await q(`
      CREATE TABLE crm_legal_contracts (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        counterparty text NOT NULL,
        body text NOT NULL,
        status text NOT NULL DEFAULT 'draft',
        starts_on date,
        ends_on date,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_legal_contracts_status_check CHECK (status IN ('draft','in_review','signed','expired','terminated'))
      )
    `);
    await q(`CREATE INDEX crm_legal_contracts_ws_idx ON crm_legal_contracts (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wrk_mail_messages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        folder text NOT NULL DEFAULT 'inbox',
        from_address text NOT NULL,
        to_address text NOT NULL,
        subject text NOT NULL,
        body text NOT NULL,
        read_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT wrk_mail_messages_folder_check CHECK (folder IN ('inbox','sent','drafts'))
      )
    `);
    await q(`CREATE INDEX wrk_mail_messages_ws_idx ON wrk_mail_messages (workspace_id, folder) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wrk_rooms (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        public_token uuid NOT NULL,
        join_url text NOT NULL,
        starts_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_rooms_token_idx ON wrk_rooms (public_token)`);

    await q(`
      CREATE TABLE wrk_tables (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        columns jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_table_rows (
        id uuid PRIMARY KEY,
        table_id uuid NOT NULL REFERENCES wrk_tables(id) ON DELETE CASCADE,
        values jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX wrk_table_rows_table_idx ON wrk_table_rows (table_id)`);

    await q(`
      CREATE TABLE svc_calls (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        direction text NOT NULL,
        caller text NOT NULL,
        callee text NOT NULL,
        status text NOT NULL DEFAULT 'queued',
        duration_seconds integer NOT NULL DEFAULT 0,
        notes text,
        ticket_id uuid,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT svc_calls_direction_check CHECK (direction IN ('inbound','outbound')),
        CONSTRAINT svc_calls_status_check CHECK (status IN ('queued','ringing','in_progress','completed','missed','abandoned'))
      )
    `);
    await q(`CREATE INDEX svc_calls_ws_idx ON svc_calls (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE svc_assist_sessions (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        code text NOT NULL,
        customer_name text NOT NULL,
        customer_email text,
        status text NOT NULL DEFAULT 'waiting',
        notes text,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT svc_assist_sessions_status_check CHECK (status IN ('waiting','live','ended'))
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_assist_sessions_code_idx ON svc_assist_sessions (code)`);

    await q(`
      CREATE TABLE peo_learning_assessments (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        course_id uuid NOT NULL REFERENCES peo_learning_courses(id) ON DELETE CASCADE,
        title text NOT NULL,
        pass_score integer NOT NULL DEFAULT 70,
        questions jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE peo_learning_attempts (
        id uuid PRIMARY KEY,
        assessment_id uuid NOT NULL REFERENCES peo_learning_assessments(id) ON DELETE CASCADE,
        employee_id uuid NOT NULL REFERENCES peo_employees(id),
        answers jsonb NOT NULL DEFAULT '{}'::jsonb,
        score integer NOT NULL,
        passed boolean NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE peo_learning_certificates (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        course_id uuid NOT NULL REFERENCES peo_learning_courses(id),
        employee_id uuid NOT NULL REFERENCES peo_employees(id),
        code text NOT NULL,
        issued_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX peo_learning_certificates_code_idx ON peo_learning_certificates (code)`);

    await q(`
      CREATE TABLE peo_staffing_placements (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        worker_name text NOT NULL,
        client_name text NOT NULL,
        role_title text NOT NULL,
        bill_rate numeric(18,2) NOT NULL DEFAULT 0,
        pay_rate numeric(18,2) NOT NULL DEFAULT 0,
        starts_on date NOT NULL,
        ends_on date,
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT peo_staffing_placements_status_check CHECK (status IN ('open','active','ended'))
      )
    `);
    await q(`CREATE INDEX peo_staffing_placements_ws_idx ON peo_staffing_placements (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_usage_meters (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        unit text NOT NULL,
        price numeric(18,4) NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE sls_usage_records (
        id uuid PRIMARY KEY,
        meter_id uuid NOT NULL REFERENCES sls_usage_meters(id) ON DELETE CASCADE,
        customer_name text NOT NULL,
        quantity numeric(18,4) NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        billed boolean NOT NULL DEFAULT false
      )
    `);
    await q(`CREATE INDEX sls_usage_records_meter_idx ON sls_usage_records (meter_id, occurred_at DESC)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_social_channels, crm_social_posts, crm_events, crm_event_registrations,
            crm_page_hits, crm_legal_contracts, wrk_mail_messages, wrk_rooms,
            wrk_tables, wrk_table_rows, svc_calls, svc_assist_sessions,
            peo_learning_assessments, peo_learning_attempts, peo_learning_certificates,
            peo_staffing_placements, sls_usage_meters, sls_usage_records
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS sls_usage_records`);
    await q(`DROP TABLE IF EXISTS sls_usage_meters`);
    await q(`DROP TABLE IF EXISTS peo_staffing_placements`);
    await q(`DROP TABLE IF EXISTS peo_learning_certificates`);
    await q(`DROP TABLE IF EXISTS peo_learning_attempts`);
    await q(`DROP TABLE IF EXISTS peo_learning_assessments`);
    await q(`DROP TABLE IF EXISTS svc_assist_sessions`);
    await q(`DROP TABLE IF EXISTS svc_calls`);
    await q(`DROP TABLE IF EXISTS wrk_table_rows`);
    await q(`DROP TABLE IF EXISTS wrk_tables`);
    await q(`DROP TABLE IF EXISTS wrk_rooms`);
    await q(`DROP TABLE IF EXISTS wrk_mail_messages`);
    await q(`DROP TABLE IF EXISTS crm_legal_contracts`);
    await q(`DROP TABLE IF EXISTS crm_page_hits`);
    await q(`DROP TABLE IF EXISTS crm_event_registrations`);
    await q(`DROP TABLE IF EXISTS crm_events`);
    await q(`DROP TABLE IF EXISTS crm_social_posts`);
    await q(`DROP TABLE IF EXISTS crm_social_channels`);
  }
}
