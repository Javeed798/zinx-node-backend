import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type AttendanceSettings = {
  workspaceId: string;
  timezone: string;
  geofencingEnabled: boolean;
  geofenceRadiusMeters: number;
  geofenceCenterLat: number | null;
  geofenceCenterLng: number | null;
  gracePeriodMinutes: number;
  defaultShiftStart: string;
  defaultShiftEnd: string;
  workingDays: number[];
  earlyDepartureFlagMinutes: number;
  excessiveBreakMinutes: number;
  autoCloseAfterHours: number;
  allowQr: boolean;
  allowBiometric: boolean;
  /** False until HR saves the settings for the first time (defaults apply). */
  configured: boolean;
};

export type AttendanceSettingsWrite = Partial<Omit<AttendanceSettings, 'workspaceId' | 'configured'>>;

export const DEFAULT_SETTINGS: Omit<AttendanceSettings, 'workspaceId'> = {
  timezone: 'UTC',
  geofencingEnabled: false,
  geofenceRadiusMeters: 100,
  geofenceCenterLat: null,
  geofenceCenterLng: null,
  gracePeriodMinutes: 5,
  defaultShiftStart: '09:00',
  defaultShiftEnd: '18:00',
  workingDays: [1, 2, 3, 4, 5],
  earlyDepartureFlagMinutes: 30,
  excessiveBreakMinutes: 90,
  autoCloseAfterHours: 16,
  allowQr: true,
  allowBiometric: true,
  configured: false,
};

const SETTINGS_SELECT = `
  SELECT workspace_id AS "workspaceId",
         timezone,
         geofencing_enabled AS "geofencingEnabled",
         geofence_radius_meters AS "geofenceRadiusMeters",
         geofence_center_lat AS "geofenceCenterLat",
         geofence_center_lng AS "geofenceCenterLng",
         grace_period_minutes AS "gracePeriodMinutes",
         to_char(default_shift_start, 'HH24:MI') AS "defaultShiftStart",
         to_char(default_shift_end, 'HH24:MI') AS "defaultShiftEnd",
         working_days::int[] AS "workingDays",
         early_departure_flag_minutes AS "earlyDepartureFlagMinutes",
         excessive_break_minutes AS "excessiveBreakMinutes",
         auto_close_after_hours AS "autoCloseAfterHours",
         allow_qr AS "allowQr",
         allow_biometric AS "allowBiometric",
         true AS configured
    FROM peo_attendance_settings`;

const COLUMN: Record<keyof AttendanceSettingsWrite, string> = {
  timezone: 'timezone',
  geofencingEnabled: 'geofencing_enabled',
  geofenceRadiusMeters: 'geofence_radius_meters',
  geofenceCenterLat: 'geofence_center_lat',
  geofenceCenterLng: 'geofence_center_lng',
  gracePeriodMinutes: 'grace_period_minutes',
  defaultShiftStart: 'default_shift_start',
  defaultShiftEnd: 'default_shift_end',
  workingDays: 'working_days',
  earlyDepartureFlagMinutes: 'early_departure_flag_minutes',
  excessiveBreakMinutes: 'excessive_break_minutes',
  autoCloseAfterHours: 'auto_close_after_hours',
  allowQr: 'allow_qr',
  allowBiometric: 'allow_biometric',
};

export type DeviceRow = {
  id: string;
  workspaceId: string;
  kind: 'qr' | 'biometric';
  name: string;
  code: string;
  locationId: string | null;
  locationName: string | null;
  isActive: boolean;
  lastUsedAt: Date | null;
  createdAt: Date;
};

const DEVICE_SELECT = `
  SELECT d.id,
         d.workspace_id AS "workspaceId",
         d.kind,
         d.name,
         d.code,
         d.location_id AS "locationId",
         l.name AS "locationName",
         d.is_active AS "isActive",
         d.last_used_at AS "lastUsedAt",
         d.created_at AS "createdAt"
    FROM peo_attendance_devices d
    LEFT JOIN peo_locations l ON l.id = d.location_id`;

export type AuditRow = {
  id: string;
  employeeId: string | null;
  employeeName: string | null;
  actorId: string | null;
  action: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
};

export class AttendanceSettingsRepository {
  async get(sql: SqlExecutor, workspaceId: string): Promise<AttendanceSettings> {
    const rows = await sql.query<AttendanceSettings>(`${SETTINGS_SELECT} WHERE workspace_id = $1`, [workspaceId]);
    return rows[0] ?? { workspaceId, ...DEFAULT_SETTINGS };
  }

  async upsert(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    values: AttendanceSettingsWrite,
  ): Promise<AttendanceSettings> {
    const merged = { ...(await this.get(sql, workspaceId)), ...values };
    await sql.query(
      `INSERT INTO peo_attendance_settings
         (workspace_id, timezone, geofencing_enabled, geofence_radius_meters, geofence_center_lat,
          geofence_center_lng, grace_period_minutes, default_shift_start, default_shift_end, working_days,
          early_departure_flag_minutes, excessive_break_minutes, auto_close_after_hours, allow_qr,
          allow_biometric, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::time,$9::time,$10::smallint[],$11,$12,$13,$14,$15,$16)
       ON CONFLICT (workspace_id) DO UPDATE SET
         ${Object.keys(values)
           .map((key) => {
             const column = COLUMN[key as keyof AttendanceSettingsWrite];
             return `${column} = EXCLUDED.${column}`;
           })
           .concat(['updated_by = EXCLUDED.updated_by', 'updated_at = now()'])
           .join(', ')}`,
      [
        workspaceId,
        merged.timezone,
        merged.geofencingEnabled,
        merged.geofenceRadiusMeters,
        merged.geofenceCenterLat,
        merged.geofenceCenterLng,
        merged.gracePeriodMinutes,
        merged.defaultShiftStart,
        merged.defaultShiftEnd,
        merged.workingDays,
        merged.earlyDepartureFlagMinutes,
        merged.excessiveBreakMinutes,
        merged.autoCloseAfterHours,
        merged.allowQr,
        merged.allowBiometric,
        userId,
      ],
    );
    return this.get(sql, workspaceId);
  }

  // --- Devices (QR stations and biometric readers) ------------------------------

  async listDevices(sql: SqlExecutor, workspaceId: string): Promise<DeviceRow[]> {
    return sql.query<DeviceRow>(
      `${DEVICE_SELECT} WHERE d.workspace_id = $1 AND d.deleted_at IS NULL ORDER BY d.kind, lower(d.name)`,
      [workspaceId],
    );
  }

  async findDevice(sql: SqlExecutor, workspaceId: string, id: string): Promise<DeviceRow | null> {
    const rows = await sql.query<DeviceRow>(
      `${DEVICE_SELECT} WHERE d.workspace_id = $1 AND d.id = $2 AND d.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findDeviceByCode(
    sql: SqlExecutor,
    workspaceId: string,
    kind: 'qr' | 'biometric',
    code: string,
  ): Promise<DeviceRow | null> {
    const rows = await sql.query<DeviceRow>(
      `${DEVICE_SELECT}
        WHERE d.workspace_id = $1 AND d.kind = $2 AND lower(d.code) = lower($3) AND d.deleted_at IS NULL`,
      [workspaceId, kind, code],
    );
    return rows[0] ?? null;
  }

  async insertDevice(
    sql: SqlExecutor,
    input: { workspaceId: string; kind: 'qr' | 'biometric'; name: string; code: string; locationId: string | null; createdBy: string },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_attendance_devices (id, workspace_id, kind, name, code, location_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, input.workspaceId, input.kind, input.name, input.code, input.locationId, input.createdBy],
    );
    return id;
  }

  async updateDevice(
    sql: SqlExecutor,
    id: string,
    values: { name?: string; locationId?: string | null; isActive?: boolean; code?: string },
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    const push = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (values.name !== undefined) push('name', values.name);
    if (values.locationId !== undefined) push('location_id', values.locationId);
    if (values.isActive !== undefined) push('is_active', values.isActive);
    if (values.code !== undefined) push('code', values.code);
    if (sets.length === 0) return;
    await sql.query(`UPDATE peo_attendance_devices SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  async deleteDevice(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(`UPDATE peo_attendance_devices SET deleted_at = now(), is_active = false WHERE id = $1`, [id]);
  }

  async touchDevice(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(`UPDATE peo_attendance_devices SET last_used_at = now() WHERE id = $1`, [id]);
  }

  // --- Audit ---------------------------------------------------------------------

  async audit(
    sql: SqlExecutor,
    entry: {
      workspaceId: string;
      employeeId?: string | null;
      actorId?: string | null;
      action: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_attendance_audit_log (id, workspace_id, employee_id, actor_id, action, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        entry.workspaceId,
        entry.employeeId ?? null,
        entry.actorId ?? null,
        entry.action,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
      ],
    );
  }

  async listAudit(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { employeeId?: string; action?: string },
    page: PageQuery,
  ): Promise<{ items: AuditRow[]; total: number }> {
    const where = `
      WHERE a.workspace_id = $1
        AND ($2::uuid IS NULL OR a.employee_id = $2)
        AND ($3::text IS NULL OR a.action = $3)`;
    const params = [workspaceId, filter.employeeId ?? null, filter.action ?? null];
    const items = await sql.query<AuditRow>(
      `SELECT a.id,
              a.employee_id AS "employeeId",
              NULLIF(trim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), '') AS "employeeName",
              a.actor_id AS "actorId",
              a.action,
              a.metadata,
              a.created_at AS "createdAt"
         FROM peo_attendance_audit_log a
         LEFT JOIN peo_employees e ON e.id = a.employee_id
         ${where}
        ORDER BY a.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_attendance_audit_log a ${where}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }
}
