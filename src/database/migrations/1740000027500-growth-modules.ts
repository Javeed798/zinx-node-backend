import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Growth desks: surveys, appointment bookings, landing pages,
 * form fields, e-sign envelopes, and storefront loyalty redemption.
 */
export class GrowthModules1740000027500 implements MigrationInterface {
  name = 'GrowthModules1740000027500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE crm_lead_forms ADD COLUMN IF NOT EXISTS fields jsonb NOT NULL DEFAULT '[]'::jsonb`);

    await q(`
      CREATE TABLE crm_surveys (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        intro            text,
        public_token     uuid NOT NULL,
        status           text NOT NULL DEFAULT 'draft',
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT crm_surveys_status_check CHECK (status IN ('draft','live','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_surveys_token_idx ON crm_surveys (public_token)`);
    await q(`CREATE INDEX crm_surveys_ws_idx ON crm_surveys (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_survey_questions (
        id          uuid PRIMARY KEY,
        survey_id   uuid NOT NULL REFERENCES crm_surveys(id) ON DELETE CASCADE,
        position    integer NOT NULL,
        prompt      text NOT NULL,
        kind        text NOT NULL,
        options     jsonb NOT NULL DEFAULT '[]'::jsonb,
        required    boolean NOT NULL DEFAULT true,
        CONSTRAINT crm_survey_questions_kind_check CHECK (kind IN ('text','choice','rating','nps'))
      )
    `);

    await q(`
      CREATE TABLE crm_survey_responses (
        id           uuid PRIMARY KEY,
        survey_id    uuid NOT NULL REFERENCES crm_surveys(id) ON DELETE CASCADE,
        email        text,
        name         text,
        submitted_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_survey_answers (
        id           uuid PRIMARY KEY,
        response_id  uuid NOT NULL REFERENCES crm_survey_responses(id) ON DELETE CASCADE,
        question_id  uuid NOT NULL REFERENCES crm_survey_questions(id) ON DELETE CASCADE,
        value        text NOT NULL
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS apt_types (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        name              text NOT NULL,
        slug              text NOT NULL,
        description       text,
        duration_minutes  integer NOT NULL DEFAULT 30,
        buffer_minutes    integer NOT NULL DEFAULT 0,
        location          text,
        host_user_id      uuid REFERENCES core_users(id),
        hours             jsonb NOT NULL DEFAULT '{"mon":[{"start":"09:00","end":"17:00"}],"tue":[{"start":"09:00","end":"17:00"}],"wed":[{"start":"09:00","end":"17:00"}],"thu":[{"start":"09:00","end":"17:00"}],"fri":[{"start":"09:00","end":"17:00"}]}',
        is_active         boolean NOT NULL DEFAULT true,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT apt_types_duration_check CHECK (duration_minutes BETWEEN 5 AND 480),
        CONSTRAINT apt_types_buffer_check CHECK (buffer_minutes BETWEEN 0 AND 240)
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS apt_types_slug_idx ON apt_types (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE IF NOT EXISTS apt_bookings (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        type_id           uuid NOT NULL REFERENCES apt_types(id),
        start_at          timestamptz NOT NULL,
        end_at            timestamptz NOT NULL,
        status            text NOT NULL DEFAULT 'booked',
        guest_name        text NOT NULL,
        guest_email       text NOT NULL,
        guest_phone       text,
        notes             text,
        company_id        uuid REFERENCES crm_companies(id),
        created_by        uuid REFERENCES core_users(id),
        cancelled_at      timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT apt_bookings_status_check CHECK (status IN ('booked','completed','cancelled','no_show')),
        CONSTRAINT apt_bookings_range_check CHECK (end_at > start_at)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS apt_bookings_when_idx ON apt_bookings (workspace_id, start_at) WHERE status = 'booked'`);
    await q(`CREATE INDEX IF NOT EXISTS apt_bookings_type_idx ON apt_bookings (type_id, start_at)`);

    await q(`
      CREATE TABLE crm_landing_pages (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        slug             text NOT NULL,
        headline         text NOT NULL,
        body             text NOT NULL,
        cta_label        text,
        cta_href         text,
        published        boolean NOT NULL DEFAULT false,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_landing_pages_slug_idx ON crm_landing_pages (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_sign_envelopes (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        title            text NOT NULL,
        document_body    text NOT NULL,
        status           text NOT NULL DEFAULT 'draft',
        created_by       uuid REFERENCES core_users(id),
        sent_at          timestamptz,
        completed_at     timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT crm_sign_envelopes_status_check CHECK (status IN ('draft','sent','completed','void'))
      )
    `);

    await q(`
      CREATE TABLE crm_sign_recipients (
        id            uuid PRIMARY KEY,
        envelope_id   uuid NOT NULL REFERENCES crm_sign_envelopes(id) ON DELETE CASCADE,
        name          text NOT NULL,
        email         text NOT NULL,
        public_token  uuid NOT NULL,
        status        text NOT NULL DEFAULT 'pending',
        signed_name   text,
        signed_at     timestamptz,
        CONSTRAINT crm_sign_recipients_status_check CHECK (status IN ('pending','signed','declined'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_sign_recipients_token_idx ON crm_sign_recipients (public_token)`);

    await q(`
      CREATE TABLE crm_sign_events (
        id            uuid PRIMARY KEY,
        envelope_id   uuid NOT NULL REFERENCES crm_sign_envelopes(id) ON DELETE CASCADE,
        recipient_id  uuid REFERENCES crm_sign_recipients(id) ON DELETE SET NULL,
        action        text NOT NULL,
        detail        text,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS loyalty_points_redeemed integer NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS loyalty_discount numeric(18,2) NOT NULL DEFAULT 0`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_surveys, crm_survey_questions, crm_survey_responses, crm_survey_answers,
            apt_types, apt_bookings, crm_landing_pages,
            crm_sign_envelopes, crm_sign_recipients, crm_sign_events
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS loyalty_discount`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS loyalty_points_redeemed`);
    await q(`DROP TABLE IF EXISTS crm_sign_events`);
    await q(`DROP TABLE IF EXISTS crm_sign_recipients`);
    await q(`DROP TABLE IF EXISTS crm_sign_envelopes`);
    await q(`DROP TABLE IF EXISTS crm_landing_pages`);
    await q(`DROP TABLE IF EXISTS apt_bookings`);
    await q(`DROP TABLE IF EXISTS apt_types`);
    await q(`DROP TABLE IF EXISTS crm_survey_answers`);
    await q(`DROP TABLE IF EXISTS crm_survey_responses`);
    await q(`DROP TABLE IF EXISTS crm_survey_questions`);
    await q(`DROP TABLE IF EXISTS crm_surveys`);
    await q(`ALTER TABLE crm_lead_forms DROP COLUMN IF EXISTS fields`);
  }
}
