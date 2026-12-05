import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * People > Time: attendance (settings, records, sessions, breaks, corrections,
 * anomalies, devices/QR stations, audit log), shifts (+ date ranged assignments and
 * swap requests), weekly timesheets with task-time entries, and overtime
 * (alerts raised by the system + approval requests raised by employees).
 */
export class PeopleTime1740000010200 implements MigrationInterface {
  name = 'PeopleTime1740000010200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // --- Settings (one row per workspace) ---------------------------------
    await q(`
      CREATE TABLE peo_attendance_settings (
        workspace_id             uuid PRIMARY KEY REFERENCES core_workspaces(id),
        timezone                 text NOT NULL DEFAULT 'UTC',
        geofencing_enabled       boolean NOT NULL DEFAULT false,
        geofence_radius_meters   integer NOT NULL DEFAULT 100,
        geofence_center_lat      double precision,
        geofence_center_lng      double precision,
        grace_period_minutes     integer NOT NULL DEFAULT 5,
        default_shift_start      time NOT NULL DEFAULT '09:00',
        default_shift_end        time NOT NULL DEFAULT '18:00',
        working_days             smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
        early_departure_flag_minutes integer NOT NULL DEFAULT 30,
        excessive_break_minutes  integer NOT NULL DEFAULT 90,
        auto_close_after_hours   integer NOT NULL DEFAULT 16,
        allow_qr                 boolean NOT NULL DEFAULT true,
        allow_biometric          boolean NOT NULL DEFAULT true,
        updated_by               uuid REFERENCES core_users(id),
        created_at               timestamptz NOT NULL DEFAULT now(),
        updated_at               timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_settings_radius_check CHECK (geofence_radius_meters BETWEEN 10 AND 100000),
        CONSTRAINT peo_att_settings_grace_check CHECK (grace_period_minutes BETWEEN 0 AND 240),
        CONSTRAINT peo_att_settings_autoclose_check CHECK (auto_close_after_hours BETWEEN 1 AND 48)
      )
    `);

    // --- Shifts ---------------------------------------------------------------
    await q(`
      CREATE TABLE peo_shifts (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        start_time       time NOT NULL,
        end_time         time NOT NULL,
        break_minutes    integer NOT NULL DEFAULT 0,
        days_of_week     smallint[] NOT NULL DEFAULT '{}',
        is_night_shift   boolean NOT NULL DEFAULT false,
        is_rotating      boolean NOT NULL DEFAULT false,
        rotation_days    integer,
        color            text,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT peo_shifts_break_check CHECK (break_minutes BETWEEN 0 AND 600),
        CONSTRAINT peo_shifts_rotation_check CHECK (rotation_days IS NULL OR rotation_days BETWEEN 1 AND 90)
      )
    `);
    await q(`
      CREATE UNIQUE INDEX peo_shifts_workspace_name_idx
        ON peo_shifts (workspace_id, lower(name)) WHERE deleted_at IS NULL
    `);
    await q(`
      ALTER TABLE peo_employees
        ADD CONSTRAINT peo_employees_shift_fk
        FOREIGN KEY (shift_id) REFERENCES peo_shifts(id) ON DELETE SET NULL
    `);
    await q(`CREATE INDEX peo_employees_shift_idx ON peo_employees (shift_id) WHERE shift_id IS NOT NULL`);

    await q(`
      CREATE TABLE peo_shift_assignments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        shift_id      uuid NOT NULL REFERENCES peo_shifts(id) ON DELETE CASCADE,
        start_date    date NOT NULL,
        end_date      date NOT NULL,
        source        text NOT NULL DEFAULT 'manual',
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_shift_assignments_source_check CHECK (source IN ('manual', 'rotation', 'swap')),
        CONSTRAINT peo_shift_assignments_range_check CHECK (end_date >= start_date)
      )
    `);
    await q(`CREATE INDEX peo_shift_assignments_lookup_idx ON peo_shift_assignments (employee_id, start_date, end_date)`);
    await q(`CREATE INDEX peo_shift_assignments_workspace_idx ON peo_shift_assignments (workspace_id, start_date)`);

    await q(`
      CREATE TABLE peo_shift_swaps (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        requester_id   uuid NOT NULL REFERENCES peo_employees(id),
        approver_id    uuid REFERENCES peo_employees(id) ON DELETE SET NULL,
        shift_id       uuid NOT NULL REFERENCES peo_shifts(id) ON DELETE CASCADE,
        swap_date      date NOT NULL,
        reason         text,
        status         text NOT NULL DEFAULT 'pending',
        decided_by     uuid REFERENCES core_users(id),
        decided_at     timestamptz,
        decision_note  text,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_shift_swaps_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'))
      )
    `);
    await q(`CREATE INDEX peo_shift_swaps_workspace_idx ON peo_shift_swaps (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX peo_shift_swaps_requester_idx ON peo_shift_swaps (requester_id)`);

    // --- Attendance records / sessions / breaks -------------------------------
    await q(`
      CREATE TABLE peo_attendance_records (
        id                       uuid PRIMARY KEY,
        workspace_id             uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id              uuid NOT NULL REFERENCES peo_employees(id),
        work_date                date NOT NULL,
        status                   text NOT NULL DEFAULT 'present',
        total_worked_seconds     integer NOT NULL DEFAULT 0,
        break_seconds            integer NOT NULL DEFAULT 0,
        overtime_seconds         integer NOT NULL DEFAULT 0,
        late_arrival_minutes     integer NOT NULL DEFAULT 0,
        early_departure_minutes  integer NOT NULL DEFAULT 0,
        missed_punches           integer NOT NULL DEFAULT 0,
        shift_id                 uuid REFERENCES peo_shifts(id) ON DELETE SET NULL,
        notes                    text,
        created_at               timestamptz NOT NULL DEFAULT now(),
        updated_at               timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_records_status_check
          CHECK (status IN ('present', 'absent', 'leave', 'holiday', 'weekend')),
        CONSTRAINT peo_att_records_unique UNIQUE (employee_id, work_date)
      )
    `);
    await q(`CREATE INDEX peo_att_records_workspace_idx ON peo_attendance_records (workspace_id, work_date DESC)`);

    await q(`
      CREATE TABLE peo_attendance_sessions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        record_id     uuid NOT NULL REFERENCES peo_attendance_records(id) ON DELETE CASCADE,
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        source        text NOT NULL DEFAULT 'web',
        device_id     text,
        location_id   uuid REFERENCES peo_locations(id) ON DELETE SET NULL,
        latitude      double precision,
        longitude     double precision,
        end_latitude  double precision,
        end_longitude double precision,
        started_at    timestamptz NOT NULL,
        ended_at      timestamptz,
        auto_closed   boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_sessions_source_check CHECK (source IN ('web', 'qr', 'biometric', 'manual')),
        CONSTRAINT peo_att_sessions_range_check CHECK (ended_at IS NULL OR ended_at >= started_at)
      )
    `);
    await q(`CREATE INDEX peo_att_sessions_record_idx ON peo_attendance_sessions (record_id, started_at)`);
    await q(`CREATE INDEX peo_att_sessions_workspace_idx ON peo_attendance_sessions (workspace_id, started_at DESC)`);
    // At most one open session per employee: makes double clock-in impossible, even under races.
    await q(`
      CREATE UNIQUE INDEX peo_att_sessions_one_open_idx
        ON peo_attendance_sessions (employee_id) WHERE ended_at IS NULL
    `);

    await q(`
      CREATE TABLE peo_attendance_breaks (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        session_id    uuid NOT NULL REFERENCES peo_attendance_sessions(id) ON DELETE CASCADE,
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        kind          text NOT NULL DEFAULT 'break',
        started_at    timestamptz NOT NULL,
        ended_at      timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_breaks_kind_check CHECK (kind IN ('break', 'lunch', 'coffee', 'personal', 'other')),
        CONSTRAINT peo_att_breaks_range_check CHECK (ended_at IS NULL OR ended_at >= started_at)
      )
    `);
    await q(`CREATE INDEX peo_att_breaks_session_idx ON peo_attendance_breaks (session_id)`);
    await q(`CREATE UNIQUE INDEX peo_att_breaks_one_open_idx ON peo_attendance_breaks (session_id) WHERE ended_at IS NULL`);

    // --- Corrections, anomalies, devices, audit ------------------------------
    await q(`
      CREATE TABLE peo_attendance_corrections (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        dates         date[] NOT NULL,
        start_time    time,
        end_time      time,
        reason        text NOT NULL,
        status        text NOT NULL DEFAULT 'pending',
        requested_by  uuid NOT NULL REFERENCES core_users(id),
        reviewed_by   uuid REFERENCES core_users(id),
        reviewed_at   timestamptz,
        review_note   text,
        device        text,
        geo           text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_corrections_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
        CONSTRAINT peo_att_corrections_dates_check
          CHECK (cardinality(dates) BETWEEN 1 AND 31),
        CONSTRAINT peo_att_corrections_times_check
          CHECK (start_time IS NOT NULL OR end_time IS NOT NULL)
      )
    `);
    await q(`CREATE INDEX peo_att_corrections_workspace_idx ON peo_attendance_corrections (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX peo_att_corrections_employee_idx ON peo_attendance_corrections (employee_id, created_at DESC)`);

    await q(`
      CREATE TABLE peo_attendance_anomalies (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id      uuid NOT NULL REFERENCES peo_employees(id),
        work_date        date NOT NULL,
        kind             text NOT NULL,
        severity         text NOT NULL DEFAULT 'medium',
        description      text NOT NULL,
        is_auto          boolean NOT NULL DEFAULT false,
        detected_at      timestamptz NOT NULL DEFAULT now(),
        resolved         boolean NOT NULL DEFAULT false,
        resolved_at      timestamptz,
        resolved_by      uuid REFERENCES core_users(id),
        resolution_note  text,
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_att_anomalies_kind_check CHECK (kind IN (
          'late_arrival', 'early_departure', 'missed_punch', 'excessive_break',
          'pattern_anomaly', 'absent', 'long_session', 'overtime', 'geofence')),
        CONSTRAINT peo_att_anomalies_severity_check CHECK (severity IN ('low', 'medium', 'high', 'critical'))
      )
    `);
    await q(`CREATE INDEX peo_att_anomalies_workspace_idx ON peo_attendance_anomalies (workspace_id, resolved, work_date DESC)`);
    await q(`CREATE INDEX peo_att_anomalies_employee_idx ON peo_attendance_anomalies (employee_id, work_date DESC)`);
    // Re-running the scanner never duplicates a finding for the same person/day/kind.
    await q(`
      CREATE UNIQUE INDEX peo_att_anomalies_auto_idx
        ON peo_attendance_anomalies (employee_id, work_date, kind) WHERE is_auto
    `);

    await q(`
      CREATE TABLE peo_attendance_devices (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        kind          text NOT NULL,
        name          text NOT NULL,
        code          text NOT NULL,
        location_id   uuid REFERENCES peo_locations(id) ON DELETE SET NULL,
        is_active     boolean NOT NULL DEFAULT true,
        last_used_at  timestamptz,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT peo_att_devices_kind_check CHECK (kind IN ('qr', 'biometric'))
      )
    `);
    await q(`
      CREATE UNIQUE INDEX peo_att_devices_code_idx
        ON peo_attendance_devices (workspace_id, kind, lower(code)) WHERE deleted_at IS NULL
    `);

    await q(`
      CREATE TABLE peo_attendance_audit_log (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id   uuid REFERENCES peo_employees(id),
        actor_id      uuid REFERENCES core_users(id),
        action        text NOT NULL,
        metadata      jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX peo_att_audit_workspace_idx ON peo_attendance_audit_log (workspace_id, created_at DESC)`);

    // --- Overtime ---------------------------------------------------------------
    await q(`
      CREATE TABLE peo_overtime_alerts (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id        uuid NOT NULL REFERENCES peo_employees(id),
        work_date          date NOT NULL,
        overtime_minutes   integer NOT NULL,
        threshold_minutes  integer NOT NULL,
        notified           boolean NOT NULL DEFAULT false,
        notified_at        timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_overtime_alerts_unique UNIQUE (employee_id, work_date)
      )
    `);
    await q(`CREATE INDEX peo_overtime_alerts_workspace_idx ON peo_overtime_alerts (workspace_id, work_date DESC)`);

    await q(`
      CREATE TABLE peo_overtime_requests (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id       uuid NOT NULL REFERENCES peo_employees(id),
        work_date         date NOT NULL,
        minutes           integer NOT NULL,
        approved_minutes  integer,
        reason            text NOT NULL,
        status            text NOT NULL DEFAULT 'pending',
        requested_by      uuid NOT NULL REFERENCES core_users(id),
        reviewed_by       uuid REFERENCES core_users(id),
        reviewed_at       timestamptz,
        review_note       text,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_overtime_requests_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
        CONSTRAINT peo_overtime_requests_minutes_check CHECK (minutes BETWEEN 15 AND 960),
        CONSTRAINT peo_overtime_requests_approved_check
          CHECK (approved_minutes IS NULL OR approved_minutes BETWEEN 0 AND 960)
      )
    `);
    await q(`CREATE INDEX peo_overtime_requests_workspace_idx ON peo_overtime_requests (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX peo_overtime_requests_employee_idx ON peo_overtime_requests (employee_id, work_date DESC)`);
    // One live request per person per day.
    await q(`
      CREATE UNIQUE INDEX peo_overtime_requests_live_idx
        ON peo_overtime_requests (employee_id, work_date) WHERE status IN ('pending', 'approved')
    `);

    // --- Timesheets -------------------------------------------------------------
    await q(`
      CREATE TABLE peo_timesheets (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        week_start    date NOT NULL,
        status        text NOT NULL DEFAULT 'draft',
        notes         text,
        submitted_at  timestamptz,
        reviewed_by   uuid REFERENCES core_users(id),
        reviewed_at   timestamptz,
        review_note   text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_timesheets_status_check
          CHECK (status IN ('draft', 'submitted', 'approved', 'rejected')),
        CONSTRAINT peo_timesheets_unique UNIQUE (employee_id, week_start)
      )
    `);
    await q(`CREATE INDEX peo_timesheets_workspace_idx ON peo_timesheets (workspace_id, status, week_start DESC)`);

    await q(`
      CREATE TABLE peo_timesheet_entries (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        timesheet_id  uuid NOT NULL REFERENCES peo_timesheets(id) ON DELETE CASCADE,
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        entry_date    date NOT NULL,
        minutes       integer NOT NULL,
        description   text,
        project_id    uuid REFERENCES prj_projects(id) ON DELETE SET NULL,
        task_id       uuid REFERENCES prj_tasks(id) ON DELETE SET NULL,
        task_name     text,
        billable      boolean NOT NULL DEFAULT false,
        hourly_rate   numeric(10, 2),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_timesheet_entries_minutes_check CHECK (minutes BETWEEN 1 AND 1440),
        CONSTRAINT peo_timesheet_entries_rate_check CHECK (hourly_rate IS NULL OR hourly_rate >= 0)
      )
    `);
    await q(`CREATE INDEX peo_timesheet_entries_sheet_idx ON peo_timesheet_entries (timesheet_id, entry_date)`);
    await q(`CREATE INDEX peo_timesheet_entries_task_idx ON peo_timesheet_entries (task_id) WHERE task_id IS NOT NULL`);

    for (const table of [
      'peo_attendance_settings',
      'peo_shifts',
      'peo_shift_assignments',
      'peo_shift_swaps',
      'peo_attendance_records',
      'peo_attendance_sessions',
      'peo_attendance_breaks',
      'peo_attendance_corrections',
      'peo_attendance_anomalies',
      'peo_attendance_devices',
      'peo_attendance_audit_log',
      'peo_overtime_alerts',
      'peo_overtime_requests',
      'peo_timesheets',
      'peo_timesheet_entries',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS peo_timesheet_entries`);
    await q(`DROP TABLE IF EXISTS peo_timesheets`);
    await q(`DROP TABLE IF EXISTS peo_overtime_requests`);
    await q(`DROP TABLE IF EXISTS peo_overtime_alerts`);
    await q(`DROP TABLE IF EXISTS peo_attendance_audit_log`);
    await q(`DROP TABLE IF EXISTS peo_attendance_devices`);
    await q(`DROP TABLE IF EXISTS peo_attendance_anomalies`);
    await q(`DROP TABLE IF EXISTS peo_attendance_corrections`);
    await q(`DROP TABLE IF EXISTS peo_attendance_breaks`);
    await q(`DROP TABLE IF EXISTS peo_attendance_sessions`);
    await q(`DROP TABLE IF EXISTS peo_attendance_records`);
    await q(`DROP TABLE IF EXISTS peo_shift_swaps`);
    await q(`DROP TABLE IF EXISTS peo_shift_assignments`);
    await q(`ALTER TABLE peo_employees DROP CONSTRAINT IF EXISTS peo_employees_shift_fk`);
    await q(`DROP INDEX IF EXISTS peo_employees_shift_idx`);
    await q(`DROP TABLE IF EXISTS peo_shifts`);
    await q(`DROP TABLE IF EXISTS peo_attendance_settings`);
  }
}
