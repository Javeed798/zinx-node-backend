import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import { PeoLocationRecord } from '../../persistence/peo-location.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type LocationRow = {
  id: string;
  workspaceId: string;
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number;
  isActive: boolean;
  isAttendanceAllowed: boolean;
  createdAt: string;
  updatedAt: string;
};

export type LocationWrite = Partial<{
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number;
  isActive: boolean;
  isAttendanceAllowed: boolean;
}>;

export type HolidayRow = {
  id: string;
  workspaceId: string;
  name: string;
  date: string;
  kind: 'public' | 'company' | 'optional';
  description: string | null;
  isRecurring: boolean;
};

export type HolidayWrite = Partial<{
  name: string;
  date: string;
  kind: string;
  description: string | null;
  isRecurring: boolean;
}>;

const LOCATION_COLUMNS: Record<keyof LocationWrite, string> = {
  name: 'name',
  address: 'address',
  city: 'city',
  state: 'state',
  country: 'country',
  latitude: 'latitude',
  longitude: 'longitude',
  radiusMeters: 'radius_meters',
  isActive: 'is_active',
  isAttendanceAllowed: 'is_attendance_allowed',
};

const HOLIDAY_COLUMNS: Record<keyof HolidayWrite, string> = {
  name: 'name',
  date: 'holiday_date',
  kind: 'kind',
  description: 'description',
  isRecurring: 'is_recurring',
};

const LOCATION_SELECT = `
  SELECT id, workspace_id AS "workspaceId", name, address, city, state, country,
         latitude, longitude, radius_meters AS "radiusMeters",
         is_active AS "isActive", is_attendance_allowed AS "isAttendanceAllowed",
         created_at AS "createdAt", updated_at AS "updatedAt"
    FROM peo_locations`;

const HOLIDAY_SELECT = `
  SELECT id, workspace_id AS "workspaceId", name,
         to_char(holiday_date, 'YYYY-MM-DD') AS date, kind, description,
         is_recurring AS "isRecurring"
    FROM peo_holidays`;

function setClause(values: object, columns: Record<string, string>, startAt: number) {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [field, value] of Object.entries(values)) {
    const column = columns[field];
    if (column === undefined || value === undefined) continue;
    params.push(value);
    sets.push(`${column} = $${startAt + params.length - 1}`);
  }
  return { sets, params };
}

export class WorkplaceRepository {
  // ---- locations ----------------------------------------------------------
  async listLocations(sql: SqlExecutor, workspaceId: string, includeInactive: boolean) {
    return sql.query<LocationRow>(
      `${LOCATION_SELECT}
        WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::boolean OR is_active)
        ORDER BY lower(name)`,
      [workspaceId, includeInactive],
    );
  }

  async findLocation(sql: SqlExecutor, workspaceId: string, id: string) {
    // const rows = await sql.query<LocationRow>(
    //   `${LOCATION_SELECT} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(PeoLocationRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      address: row.address,
      city: row.city,
      state: row.state,
      country: row.country,
      latitude: row.latitude,
      longitude: row.longitude,
      radiusMeters: row.radiusMeters,
      isActive: row.isActive,
      isAttendanceAllowed: row.isAttendanceAllowed,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    } as unknown as LocationRow;
  }

  async locationNameTaken(sql: SqlExecutor, workspaceId: string, name: string, exceptId?: string) {
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM peo_locations
        WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async insertLocation(sql: SqlExecutor, id: string, workspaceId: string, createdBy: string, values: LocationWrite) {
    await sql.query(
      `INSERT INTO peo_locations
         (id, workspace_id, name, address, city, state, country, latitude, longitude,
          radius_meters, is_active, is_attendance_allowed, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        workspaceId,
        values.name,
        values.address ?? null,
        values.city ?? null,
        values.state ?? null,
        values.country ?? null,
        values.latitude ?? null,
        values.longitude ?? null,
        values.radiusMeters ?? 100,
        values.isActive ?? true,
        values.isAttendanceAllowed ?? true,
        createdBy,
      ],
    );
  }

  async updateLocation(sql: SqlExecutor, workspaceId: string, id: string, values: LocationWrite) {
    const { sets, params } = setClause(values, LOCATION_COLUMNS, 3);
    if (sets.length === 0) return;
    await sql.query(
      `UPDATE peo_locations SET ${sets.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, ...params],
    );
  }

  async deleteLocation(sql: SqlExecutor, workspaceId: string, id: string) {
    await sql.query(
      `UPDATE peo_locations SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  // ---- holidays -----------------------------------------------------------
  /** Recurring holidays are projected onto the requested year. */
  async listHolidays(sql: SqlExecutor, workspaceId: string, year: number) {
    return sql.query<HolidayRow>(
      `SELECT id, workspace_id AS "workspaceId", name,
              to_char(
                CASE WHEN is_recurring
                  THEN make_date($2::int, extract(month FROM holiday_date)::int,
                                 LEAST(extract(day FROM holiday_date)::int,
                                   extract(day FROM (date_trunc('month', make_date($2::int, extract(month FROM holiday_date)::int, 1))
                                     + interval '1 month - 1 day'))::int))
                  ELSE holiday_date END, 'YYYY-MM-DD') AS date,
              kind, description, is_recurring AS "isRecurring"
         FROM peo_holidays
        WHERE workspace_id = $1 AND deleted_at IS NULL
          AND (is_recurring OR extract(year FROM holiday_date)::int = $2::int)
        ORDER BY 4, lower(name)`,
      [workspaceId, year],
    );
  }

  async findHoliday(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<HolidayRow>(
      `${HOLIDAY_SELECT} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async holidayTaken(sql: SqlExecutor, workspaceId: string, date: string, name: string, exceptId?: string) {
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM peo_holidays
        WHERE workspace_id = $1 AND holiday_date = $2::date AND lower(name) = lower($3)
          AND deleted_at IS NULL AND ($4::uuid IS NULL OR id <> $4)`,
      [workspaceId, date, name, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async insertHoliday(sql: SqlExecutor, id: string, workspaceId: string, createdBy: string, values: HolidayWrite) {
    await sql.query(
      `INSERT INTO peo_holidays (id, workspace_id, name, holiday_date, kind, description, is_recurring, created_by)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)`,
      [
        id,
        workspaceId,
        values.name,
        values.date,
        values.kind ?? 'public',
        values.description ?? null,
        values.isRecurring ?? false,
        createdBy,
      ],
    );
  }

  async updateHoliday(sql: SqlExecutor, workspaceId: string, id: string, values: HolidayWrite) {
    const { sets, params } = setClause(values, HOLIDAY_COLUMNS, 3);
    if (sets.length === 0) return;
    await sql.query(
      `UPDATE peo_holidays SET ${sets.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, ...params],
    );
  }

  async deleteHoliday(sql: SqlExecutor, workspaceId: string, id: string) {
    await sql.query(
      `UPDATE peo_holidays SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }
}
