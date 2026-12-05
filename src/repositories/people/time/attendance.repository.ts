import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type RecordCore = {
  id: string;
  workspaceId: string;
  employeeId: string;
  workDate: string;
  status: string;
  totalWorkedSeconds: number;
  breakSeconds: number;
  overtimeSeconds: number;
  lateArrivalMinutes: number;
  earlyDepartureMinutes: number;
  missedPunches: number;
  shiftId: string | null;
  notes: string | null;
};

export type SessionRow = {
  id: string;
  recordId: string;
  employeeId: string;
  source: string;
  deviceId: string | null;
  locationId: string | null;
  locationName: string | null;
  latitude: number | null;
  longitude: number | null;
  endLatitude: number | null;
  endLongitude: number | null;
  startedAt: Date;
  endedAt: Date | null;
  autoClosed: boolean;
  breaks: BreakRow[];
};

export type BreakRow = {
  id: string;
  sessionId: string;
  kind: string;
  startedAt: Date;
  endedAt: Date | null;
};

export type EffectiveShift = {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes: number;
  daysOfWeek: number[];
  isNightShift: boolean;
};

export type RecordTotals = {
  grossSeconds: number;
  breakSeconds: number;
  firstStart: Date | null;
  lastEnd: Date | null;
  sessions: number;
  openSessions: number;
  autoClosed: number;
};

export const RECORD_COLUMNS = `
  r.id,
  r.workspace_id AS "workspaceId",
  r.employee_id AS "employeeId",
  to_char(r.work_date, 'YYYY-MM-DD') AS "workDate",
  r.status,
  r.total_worked_seconds AS "totalWorkedSeconds",
  r.break_seconds AS "breakSeconds",
  r.overtime_seconds AS "overtimeSeconds",
  r.late_arrival_minutes AS "lateArrivalMinutes",
  r.early_departure_minutes AS "earlyDepartureMinutes",
  r.missed_punches AS "missedPunches",
  r.shift_id AS "shiftId",
  r.notes`;

const SESSION_SELECT = `
  SELECT s.id,
         s.record_id AS "recordId",
         s.employee_id AS "employeeId",
         s.source,
         s.device_id AS "deviceId",
         s.location_id AS "locationId",
         l.name AS "locationName",
         s.latitude,
         s.longitude,
         s.end_latitude AS "endLatitude",
         s.end_longitude AS "endLongitude",
         s.started_at AS "startedAt",
         s.ended_at AS "endedAt",
         s.auto_closed AS "autoClosed"
    FROM peo_attendance_sessions s
    LEFT JOIN peo_locations l ON l.id = s.location_id`;

type SessionBase = Omit<SessionRow, 'breaks'>;

export class AttendanceRepository {
  async effectiveShift(sql: SqlExecutor, employeeId: string, date: string): Promise<EffectiveShift | null> {
    const rows = await sql.query<EffectiveShift>(
      `SELECT s.id,
              s.name,
              to_char(s.start_time, 'HH24:MI') AS "startTime",
              to_char(s.end_time, 'HH24:MI') AS "endTime",
              s.break_minutes AS "breakMinutes",
              s.days_of_week::int[] AS "daysOfWeek",
              s.is_night_shift AS "isNightShift"
         FROM peo_shifts s
        WHERE s.deleted_at IS NULL
          AND s.id = COALESCE(
            (SELECT a.shift_id FROM peo_shift_assignments a
              WHERE a.employee_id = $1 AND $2::date BETWEEN a.start_date AND a.end_date
              ORDER BY (a.source = 'swap') DESC, a.created_at DESC LIMIT 1),
            (SELECT e.shift_id FROM peo_employees e WHERE e.id = $1))`,
      [employeeId, date],
    );
    return rows[0] ?? null;
  }

  async upsertRecord(
    sql: SqlExecutor,
    input: { workspaceId: string; employeeId: string; workDate: string; shiftId: string | null },
  ): Promise<RecordCore> {
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO peo_attendance_records (id, workspace_id, employee_id, work_date, status, shift_id)
       VALUES ($1, $2, $3, $4::date, 'present', $5)
       ON CONFLICT (employee_id, work_date) DO UPDATE
         SET status = 'present',
             shift_id = COALESCE(peo_attendance_records.shift_id, EXCLUDED.shift_id),
             updated_at = now()
       RETURNING id`,
      [randomUUID(), input.workspaceId, input.employeeId, input.workDate, input.shiftId],
    );
    const record = await this.findRecord(sql, input.workspaceId, rows[0]!.id);
    return record!;
  }

  async findRecord(sql: SqlExecutor, workspaceId: string, id: string): Promise<RecordCore | null> {
    const rows = await sql.query<RecordCore>(
      `SELECT ${RECORD_COLUMNS} FROM peo_attendance_records r WHERE r.workspace_id = $1 AND r.id = $2`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findRecordByDay(sql: SqlExecutor, employeeId: string, workDate: string): Promise<RecordCore | null> {
    const rows = await sql.query<RecordCore>(
      `SELECT ${RECORD_COLUMNS} FROM peo_attendance_records r
        WHERE r.employee_id = $1 AND r.work_date = $2::date`,
      [employeeId, workDate],
    );
    return rows[0] ?? null;
  }

  async setLateArrival(sql: SqlExecutor, recordId: string, minutes: number): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_records SET late_arrival_minutes = $2, updated_at = now() WHERE id = $1`,
      [recordId, minutes],
    );
  }

  async countSessions(sql: SqlExecutor, recordId: string): Promise<number> {
    const rows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_attendance_sessions WHERE record_id = $1`,
      [recordId],
    );
    return rows[0]?.total ?? 0;
  }

  async insertSession(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      recordId: string;
      employeeId: string;
      source: string;
      deviceId: string | null;
      locationId: string | null;
      latitude: number | null;
      longitude: number | null;
      startedAt: Date;
      endedAt?: Date | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_attendance_sessions
         (id, workspace_id, record_id, employee_id, source, device_id, location_id, latitude, longitude,
          started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        id,
        input.workspaceId,
        input.recordId,
        input.employeeId,
        input.source,
        input.deviceId,
        input.locationId,
        input.latitude,
        input.longitude,
        input.startedAt,
        input.endedAt ?? null,
      ],
    );
    return id;
  }

  async findOpenSession(sql: SqlExecutor, employeeId: string): Promise<SessionRow | null> {
    const rows = await sql.query<SessionBase>(`${SESSION_SELECT} WHERE s.employee_id = $1 AND s.ended_at IS NULL`, [
      employeeId,
    ]);
    const base = rows[0];
    if (base === undefined) return null;
    const breaks = await this.breaksFor(sql, [base.id]);
    return { ...base, breaks: breaks.filter((item) => item.sessionId === base.id) };
  }

  async findSession(sql: SqlExecutor, workspaceId: string, id: string): Promise<SessionRow | null> {
    const rows = await sql.query<SessionBase>(`${SESSION_SELECT} WHERE s.workspace_id = $1 AND s.id = $2`, [
      workspaceId,
      id,
    ]);
    const base = rows[0];
    if (base === undefined) return null;
    const breaks = await this.breaksFor(sql, [base.id]);
    return { ...base, breaks };
  }

  async sessionsForRecord(sql: SqlExecutor, recordId: string): Promise<SessionRow[]> {
    const rows = await sql.query<SessionBase>(`${SESSION_SELECT} WHERE s.record_id = $1 ORDER BY s.started_at`, [
      recordId,
    ]);
    const breaks = await this.breaksFor(
      sql,
      rows.map((row) => row.id),
    );
    return rows.map((row) => ({ ...row, breaks: breaks.filter((item) => item.sessionId === row.id) }));
  }

  async closeSession(
    sql: SqlExecutor,
    id: string,
    endedAt: Date,
    end: { latitude: number | null; longitude: number | null; auto: boolean },
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_sessions
          SET ended_at = GREATEST($2::timestamptz, started_at), end_latitude = $3, end_longitude = $4,
              auto_closed = $5, updated_at = now()
        WHERE id = $1`,
      [id, endedAt, end.latitude, end.longitude, end.auto],
    );
  }

  /** Used by approved corrections. Callers validate that the range stays ordered. */
  async setSessionTimes(
    sql: SqlExecutor,
    id: string,
    times: { startedAt?: Date; endedAt?: Date },
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_sessions
          SET started_at = COALESCE($2::timestamptz, started_at),
              ended_at = COALESCE($3::timestamptz, ended_at),
              auto_closed = CASE WHEN $3::timestamptz IS NOT NULL THEN false ELSE auto_closed END,
              updated_at = now()
        WHERE id = $1`,
      [id, times.startedAt ?? null, times.endedAt ?? null],
    );
  }

  async breaksFor(sql: SqlExecutor, sessionIds: readonly string[]): Promise<BreakRow[]> {
    if (sessionIds.length === 0) return [];
    return sql.query<BreakRow>(
      `SELECT id, session_id AS "sessionId", kind, started_at AS "startedAt", ended_at AS "endedAt"
         FROM peo_attendance_breaks
        WHERE session_id = ANY($1::uuid[])
        ORDER BY started_at`,
      [sessionIds],
    );
  }

  async insertBreak(
    sql: SqlExecutor,
    input: { workspaceId: string; sessionId: string; employeeId: string; kind: string; startedAt: Date },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_attendance_breaks (id, workspace_id, session_id, employee_id, kind, started_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, input.workspaceId, input.sessionId, input.employeeId, input.kind, input.startedAt],
    );
    return id;
  }

  async closeOpenBreaks(sql: SqlExecutor, sessionId: string, endedAt: Date): Promise<number> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_attendance_breaks SET ended_at = GREATEST($2::timestamptz, started_at)
        WHERE session_id = $1 AND ended_at IS NULL RETURNING id`,
      [sessionId, endedAt],
    );
    return rows.length;
  }

  async totals(sql: SqlExecutor, recordId: string): Promise<RecordTotals> {
    const rows = await sql.query<RecordTotals>(
      `SELECT coalesce(sum(extract(epoch FROM (s.ended_at - s.started_at))) FILTER (WHERE s.ended_at IS NOT NULL), 0)::int
                AS "grossSeconds",
              coalesce((SELECT sum(extract(epoch FROM (b.ended_at - b.started_at)))
                          FROM peo_attendance_breaks b
                          JOIN peo_attendance_sessions s2 ON s2.id = b.session_id
                         WHERE s2.record_id = $1 AND s2.ended_at IS NOT NULL AND b.ended_at IS NOT NULL), 0)::int
                AS "breakSeconds",
              min(s.started_at) AS "firstStart",
              max(s.ended_at) AS "lastEnd",
              count(*)::int AS sessions,
              (count(*) FILTER (WHERE s.ended_at IS NULL))::int AS "openSessions",
              (count(*) FILTER (WHERE s.auto_closed))::int AS "autoClosed"
         FROM peo_attendance_sessions s
        WHERE s.record_id = $1`,
      [recordId],
    );
    return rows[0]!;
  }

  async saveMetrics(
    sql: SqlExecutor,
    recordId: string,
    metrics: {
      totalWorkedSeconds: number;
      breakSeconds: number;
      overtimeSeconds: number;
      earlyDepartureMinutes: number;
      missedPunches: number;
    },
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_attendance_records
          SET total_worked_seconds = $2, break_seconds = $3, overtime_seconds = $4,
              early_departure_minutes = $5, missed_punches = $6, updated_at = now()
        WHERE id = $1`,
      [
        recordId,
        metrics.totalWorkedSeconds,
        metrics.breakSeconds,
        metrics.overtimeSeconds,
        metrics.earlyDepartureMinutes,
        metrics.missedPunches,
      ],
    );
  }

  async upsertOvertimeAlert(
    sql: SqlExecutor,
    input: { workspaceId: string; employeeId: string; workDate: string; overtimeMinutes: number; thresholdMinutes: number },
  ): Promise<{ created: boolean }> {
    const rows = await sql.query<{ created: boolean }>(
      `INSERT INTO peo_overtime_alerts (id, workspace_id, employee_id, work_date, overtime_minutes, threshold_minutes)
       VALUES ($1, $2, $3, $4::date, $5, $6)
       ON CONFLICT (employee_id, work_date) DO UPDATE
         SET overtime_minutes = EXCLUDED.overtime_minutes,
             threshold_minutes = EXCLUDED.threshold_minutes,
             updated_at = now()
       RETURNING (xmax = 0) AS created`,
      [randomUUID(), input.workspaceId, input.employeeId, input.workDate, input.overtimeMinutes, input.thresholdMinutes],
    );
    return { created: rows[0]?.created ?? false };
  }

  async clearOvertimeAlert(sql: SqlExecutor, employeeId: string, workDate: string): Promise<void> {
    await sql.query(`DELETE FROM peo_overtime_alerts WHERE employee_id = $1 AND work_date = $2::date`, [
      employeeId,
      workDate,
    ]);
  }

  async markAlertNotified(sql: SqlExecutor, employeeId: string, workDate: string): Promise<void> {
    await sql.query(
      `UPDATE peo_overtime_alerts SET notified = true, notified_at = now()
        WHERE employee_id = $1 AND work_date = $2::date`,
      [employeeId, workDate],
    );
  }

  /** Sessions still open and older than their workspace's auto-close window. */
  async staleOpenSessions(
    sql: SqlExecutor,
    workspaceId: string | null,
  ): Promise<
    {
      id: string;
      workspaceId: string;
      employeeId: string;
      recordId: string;
      startedAt: Date;
      workDate: string;
      autoCloseAfterHours: number;
    }[]
  > {
    return sql.query(
      `SELECT s.id,
              s.workspace_id AS "workspaceId",
              s.employee_id AS "employeeId",
              s.record_id AS "recordId",
              s.started_at AS "startedAt",
              to_char(r.work_date, 'YYYY-MM-DD') AS "workDate",
              coalesce(st.auto_close_after_hours, 16) AS "autoCloseAfterHours"
         FROM peo_attendance_sessions s
         JOIN peo_attendance_records r ON r.id = s.record_id
         LEFT JOIN peo_attendance_settings st ON st.workspace_id = s.workspace_id
        WHERE s.ended_at IS NULL
          AND ($1::uuid IS NULL OR s.workspace_id = $1)
          AND s.started_at < now() - make_interval(hours => coalesce(st.auto_close_after_hours, 16))`,
      [workspaceId],
    );
  }
}
