import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * People (HR) core: employees, work locations, holidays, announcements and
 * the generic in-app notification feed every People module writes to.
 */
export class PeopleCore1740000010000 implements MigrationInterface {
  name = 'PeopleCore1740000010000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE peo_employees (
        id                        uuid PRIMARY KEY,
        organization_id           uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id              uuid NOT NULL REFERENCES core_workspaces(id),
        user_id                   uuid REFERENCES core_users(id),
        employee_code             text,
        first_name                text NOT NULL,
        last_name                 text NOT NULL,
        email                     text NOT NULL,
        phone                     text,
        job_title                 text NOT NULL,
        department_id             uuid REFERENCES cfg_options(id),
        designation_id            uuid REFERENCES cfg_options(id),
        manager_id                uuid REFERENCES peo_employees(id),
        employment_type           text NOT NULL DEFAULT 'full_time',
        status                    text NOT NULL DEFAULT 'active',
        join_date                 date NOT NULL,
        leave_date                date,
        salary                    numeric(14, 2),
        currency                  text NOT NULL DEFAULT 'USD',
        address                   text,
        city                      text,
        state                     text,
        country                   text,
        avatar_url                text,
        bio                       text,
        skills                    text[] NOT NULL DEFAULT '{}',
        emergency_contact_name    text,
        emergency_contact_phone   text,
        leave_balance             numeric(6, 2) NOT NULL DEFAULT 0,
        overtime_threshold_minutes integer NOT NULL DEFAULT 480,
        shift_id                  uuid,
        created_by                uuid NOT NULL REFERENCES core_users(id),
        created_at                timestamptz NOT NULL DEFAULT now(),
        updated_at                timestamptz NOT NULL DEFAULT now(),
        deleted_at                timestamptz,
        CONSTRAINT peo_employees_status_check
          CHECK (status IN ('active', 'inactive', 'on_leave', 'terminated')),
        CONSTRAINT peo_employees_type_check
          CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'intern')),
        CONSTRAINT peo_employees_manager_self_check CHECK (manager_id IS NULL OR manager_id <> id)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_employees_workspace_email_idx
        ON peo_employees (workspace_id, lower(email))
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_employees_workspace_user_idx
        ON peo_employees (workspace_id, user_id)
        WHERE user_id IS NOT NULL AND deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_employees_workspace_code_idx
        ON peo_employees (workspace_id, lower(employee_code))
        WHERE employee_code IS NOT NULL AND deleted_at IS NULL
    `);
    await queryRunner.query(`CREATE INDEX peo_employees_workspace_status_idx ON peo_employees (workspace_id, status) WHERE deleted_at IS NULL`);
    await queryRunner.query(`CREATE INDEX peo_employees_manager_idx ON peo_employees (manager_id) WHERE deleted_at IS NULL`);
    await queryRunner.query(`CREATE INDEX peo_employees_department_idx ON peo_employees (department_id) WHERE deleted_at IS NULL`);

    await queryRunner.query(`
      CREATE TABLE peo_locations (
        id                     uuid PRIMARY KEY,
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        name                   text NOT NULL,
        address                text,
        city                   text,
        state                  text,
        country                text,
        latitude               double precision,
        longitude              double precision,
        radius_meters          integer NOT NULL DEFAULT 100,
        is_active              boolean NOT NULL DEFAULT true,
        is_attendance_allowed  boolean NOT NULL DEFAULT true,
        created_by             uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        deleted_at             timestamptz,
        CONSTRAINT peo_locations_radius_check CHECK (radius_meters BETWEEN 10 AND 100000)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_locations_workspace_name_idx
        ON peo_locations (workspace_id, lower(name))
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE peo_holidays (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        holiday_date  date NOT NULL,
        kind          text NOT NULL DEFAULT 'public',
        description   text,
        is_recurring  boolean NOT NULL DEFAULT false,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT peo_holidays_kind_check CHECK (kind IN ('public', 'company', 'optional'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_holidays_workspace_date_name_idx
        ON peo_holidays (workspace_id, holiday_date, lower(name))
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE peo_announcements (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        title                 text NOT NULL,
        content               text NOT NULL,
        priority              text NOT NULL DEFAULT 'medium',
        status                text NOT NULL DEFAULT 'draft',
        is_pinned             boolean NOT NULL DEFAULT false,
        published_at          timestamptz,
        expires_at            timestamptz,
        target_department_id  uuid REFERENCES cfg_options(id),
        created_by            uuid NOT NULL REFERENCES core_users(id),
        updated_by            uuid REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        deleted_at            timestamptz,
        CONSTRAINT peo_announcements_priority_check
          CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        CONSTRAINT peo_announcements_status_check
          CHECK (status IN ('draft', 'published', 'archived'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX peo_announcements_workspace_idx
        ON peo_announcements (workspace_id, status, is_pinned DESC, published_at DESC)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE peo_notifications (
        id            uuid PRIMARY KEY,
        user_id       uuid NOT NULL REFERENCES core_users(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        kind          text NOT NULL DEFAULT 'info',
        title         text NOT NULL,
        body          text NOT NULL DEFAULT '',
        action_url    text,
        metadata      jsonb,
        actor_id      uuid REFERENCES core_users(id),
        read_at       timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX peo_notifications_user_idx
        ON peo_notifications (user_id, workspace_id, created_at DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX peo_notifications_unread_idx
        ON peo_notifications (user_id, workspace_id)
        WHERE read_at IS NULL
    `);

    for (const table of [
      'peo_employees',
      'peo_locations',
      'peo_holidays',
      'peo_announcements',
      'peo_notifications',
    ]) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS peo_notifications`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_announcements`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_holidays`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_locations`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_employees`);
  }
}
