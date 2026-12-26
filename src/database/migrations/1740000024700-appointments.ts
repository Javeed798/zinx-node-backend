import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Appointments (`apt`): bookable meeting types with weekly hours, staff calendar,
 * and a public booking page keyed by workspace slug.
 */
export class Appointments1740000024700 implements MigrationInterface {
  name = 'Appointments1740000024700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE apt_types (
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
    await q(`CREATE UNIQUE INDEX apt_types_slug_idx ON apt_types (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE apt_bookings (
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
    await q(`CREATE INDEX apt_bookings_when_idx ON apt_bookings (workspace_id, start_at) WHERE status = 'booked'`);
    await q(`CREATE INDEX apt_bookings_type_idx ON apt_bookings (type_id, start_at)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON apt_types, apt_bookings TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS apt_bookings`);
    await q(`DROP TABLE IF EXISTS apt_types`);
  }
}
