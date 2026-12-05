import { IsNull } from 'typeorm';

import { orm } from '../../../database/orm.js';
import { PeoEmployeeRecord } from '../../../persistence/peo-employee.record.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

/** The slice of an employee the time modules need (read-only; employees own the table). */
export type TimeEmployee = {
  id: string;
  userId: string | null;
  firstName: string;
  lastName: string;
  name: string;
  email: string;
  status: string;
  joinDate: string;
  departmentId: string | null;
  departmentName: string | null;
  managerId: string | null;
  managerUserId: string | null;
  shiftId: string | null;
  overtimeThresholdMinutes: number;
};

const SELECT = `
  SELECT e.id,
         e.user_id AS "userId",
         e.first_name AS "firstName",
         e.last_name AS "lastName",
         trim(e.first_name || ' ' || e.last_name) AS name,
         e.email,
         e.status,
         to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate",
         e.department_id AS "departmentId",
         d.name AS "departmentName",
         e.manager_id AS "managerId",
         m.user_id AS "managerUserId",
         e.shift_id AS "shiftId",
         e.overtime_threshold_minutes AS "overtimeThresholdMinutes"
    FROM peo_employees e
    LEFT JOIN cfg_options d ON d.id = e.department_id
    LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL`;

export class TimeEmployeeRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<TimeEmployee | null> {
    const rows = await sql.query<TimeEmployee>(
      `${SELECT} WHERE e.workspace_id = $1 AND e.id = $2 AND e.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findMany(sql: SqlExecutor, workspaceId: string, ids: readonly string[]): Promise<TimeEmployee[]> {
    if (ids.length === 0) return [];
    return sql.query<TimeEmployee>(
      `${SELECT} WHERE e.workspace_id = $1 AND e.id = ANY($2::uuid[]) AND e.deleted_at IS NULL`,
      [workspaceId, ids],
    );
  }

  /** Employee ids that report directly to `managerId`. */
  async reportIds(sql: SqlExecutor, workspaceId: string, managerId: string): Promise<string[]> {
    // const rows = await sql.query<{ id: string }>(
    //   `SELECT id FROM peo_employees
    //     WHERE workspace_id = $1 AND manager_id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, managerId],
    // );
    const rows = await orm().find(PeoEmployeeRecord, {
      where: { workspaceId, managerId, deletedAt: IsNull() },
    });
    return rows.map((row) => row.id);
  }

  /**
   * Employees in scope (`ids === null` means everyone) who are currently employed.
   * Used for rosters, "not clocked in yet" and absenteeism denominators.
   */
  async listActive(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    departmentId?: string | null,
  ): Promise<TimeEmployee[]> {
    return sql.query<TimeEmployee>(
      `${SELECT}
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
          AND e.status IN ('active', 'on_leave')
          AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR e.department_id = $3)
        ORDER BY lower(e.first_name), lower(e.last_name)`,
      [workspaceId, ids, departmentId ?? null],
    );
  }

  async setOvertimeThreshold(sql: SqlExecutor, workspaceId: string, id: string, minutes: number): Promise<void> {
    await sql.query(
      `UPDATE peo_employees SET overtime_threshold_minutes = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, minutes],
    );
  }

  async holidays(
    sql: SqlExecutor,
    workspaceId: string,
    from: string,
    to: string,
  ): Promise<{ date: string; name: string; kind: string }[]> {
    return sql.query<{ date: string; name: string; kind: string }>(
      `SELECT to_char(holiday_date, 'YYYY-MM-DD') AS date, name, kind
         FROM peo_holidays
        WHERE workspace_id = $1 AND deleted_at IS NULL AND holiday_date BETWEEN $2::date AND $3::date
        ORDER BY holiday_date`,
      [workspaceId, from, to],
    );
  }

  async locations(
    sql: SqlExecutor,
    workspaceId: string,
  ): Promise<
    { id: string; name: string; latitude: number; longitude: number; radiusMeters: number }[]
  > {
    return sql.query<{ id: string; name: string; latitude: number; longitude: number; radiusMeters: number }>(
      `SELECT id, name, latitude, longitude, radius_meters AS "radiusMeters"
         FROM peo_locations
        WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active AND is_attendance_allowed
          AND latitude IS NOT NULL AND longitude IS NOT NULL`,
      [workspaceId],
    );
  }
}
