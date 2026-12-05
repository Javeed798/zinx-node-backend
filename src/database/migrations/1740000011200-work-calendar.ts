import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkCalendar1740000011200 implements MigrationInterface {
  name = 'WorkCalendar1740000011200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE wrk_calendar_events (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        title             text NOT NULL,
        description       text,
        event_type        text NOT NULL DEFAULT 'meeting',
        starts_at         timestamptz NOT NULL,
        ends_at           timestamptz NOT NULL,
        all_day           boolean NOT NULL DEFAULT false,
        location          text,
        meeting_url       text,
        organizer_user_id uuid NOT NULL REFERENCES core_users(id),
        visibility        text NOT NULL DEFAULT 'workspace',
        project_id        uuid REFERENCES prj_projects(id),
        attendee_user_ids uuid[] NOT NULL DEFAULT '{}',
        status            text NOT NULL DEFAULT 'confirmed',
        created_by        uuid NOT NULL REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT wrk_calendar_events_type_check CHECK (event_type IN ('meeting','schedule','focus','block')),
        CONSTRAINT wrk_calendar_events_visibility_check CHECK (visibility IN ('private','workspace')),
        CONSTRAINT wrk_calendar_events_status_check CHECK (status IN ('confirmed','cancelled')),
        CONSTRAINT wrk_calendar_events_range_check CHECK (ends_at > starts_at)
      )
    `);

    await q(`
      CREATE INDEX wrk_calendar_events_workspace_range_idx
        ON wrk_calendar_events (workspace_id, starts_at, ends_at)
        WHERE deleted_at IS NULL
    `);

    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_calendar_events TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS wrk_calendar_events`);
  }
}
