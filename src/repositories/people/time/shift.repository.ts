import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type ShiftRow = {
  id: string;
  workspaceId: string;
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes: number;
  daysOfWeek: number[];
  isNightShift: boolean;
  isRotating: boolean;
  rotationDays: number | null;
  color: string | null;
  employeeCount: number;
  createdAt: Date;
};

export type ShiftWrite = {
  name?: string;
  startTime?: string;
  endTime?: string;
  breakMinutes?: number;
  daysOfWeek?: number[];
  isNightShift?: boolean;
  isRotating?: boolean;
  rotationDays?: number | null;
  color?: string | null;
};

export type ShiftMember = { id: string; name: string; email: string; departmentName: string | null; jobTitle: string };

export type AssignmentRow = {
  employeeId: string;
  shiftId: string;
  startDate: string;
  endDate: string;
  source: string;
  createdAt: Date;
};

const SELECT = `
  SELECT s.id,
         s.workspace_id AS "workspaceId",
         s.name,
         to_char(s.start_time, 'HH24:MI') AS "startTime",
         to_char(s.end_time, 'HH24:MI') AS "endTime",
         s.break_minutes AS "breakMinutes",
         s.days_of_week::int[] AS "daysOfWeek",
         s.is_night_shift AS "isNightShift",
         s.is_rotating AS "isRotating",
         s.rotation_days AS "rotationDays",
         s.color,
         (SELECT count(*)::int FROM peo_employees e
           WHERE e.shift_id = s.id AND e.deleted_at IS NULL) AS "employeeCount",
         s.created_at AS "createdAt"
    FROM peo_shifts s`;

const COLUMN: Record<keyof ShiftWrite, { column: string; cast?: string }> = {
  name: { column: 'name' },
  startTime: { column: 'start_time', cast: '::time' },
  endTime: { column: 'end_time', cast: '::time' },
  breakMinutes: { column: 'break_minutes' },
  daysOfWeek: { column: 'days_of_week', cast: '::smallint[]' },
  isNightShift: { column: 'is_night_shift' },
  isRotating: { column: 'is_rotating' },
  rotationDays: { column: 'rotation_days' },
  color: { column: 'color' },
};

export class ShiftRepository {
  async list(sql: SqlExecutor, workspaceId: string): Promise<ShiftRow[]> {
    return sql.query<ShiftRow>(
      `${SELECT} WHERE s.workspace_id = $1 AND s.deleted_at IS NULL ORDER BY s.start_time, lower(s.name)`,
      [workspaceId],
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ShiftRow | null> {
    const rows = await sql.query<ShiftRow>(
      `${SELECT} WHERE s.workspace_id = $1 AND s.id = $2 AND s.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findMany(sql: SqlExecutor, workspaceId: string, ids: readonly string[]): Promise<ShiftRow[]> {
    if (ids.length === 0) return [];
    return sql.query<ShiftRow>(
      `${SELECT} WHERE s.workspace_id = $1 AND s.id = ANY($2::uuid[]) AND s.deleted_at IS NULL`,
      [workspaceId, ids],
    );
  }

  async nameTaken(sql: SqlExecutor, workspaceId: string, name: string, exceptId?: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_shifts
        WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async insert(sql: SqlExecutor, workspaceId: string, createdBy: string, values: Required<Pick<ShiftWrite, 'name' | 'startTime' | 'endTime'>> & ShiftWrite): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_shifts
         (id, workspace_id, name, start_time, end_time, break_minutes, days_of_week, is_night_shift,
          is_rotating, rotation_days, color, created_by)
       VALUES ($1, $2, $3, $4::time, $5::time, $6, $7::smallint[], $8, $9, $10, $11, $12)`,
      [
        id,
        workspaceId,
        values.name,
        values.startTime,
        values.endTime,
        values.breakMinutes ?? 0,
        values.daysOfWeek ?? [],
        values.isNightShift ?? false,
        values.isRotating ?? false,
        values.rotationDays ?? null,
        values.color ?? null,
        createdBy,
      ],
    );
    return id;
  }

  async update(sql: SqlExecutor, id: string, values: ShiftWrite): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [key, value] of Object.entries(values) as [keyof ShiftWrite, unknown][]) {
      if (value === undefined) continue;
      const meta = COLUMN[key];
      params.push(value);
      sets.push(`${meta.column} = $${params.length}${meta.cast ?? ''}`);
    }
    if (sets.length === 0) return;
    await sql.query(`UPDATE peo_shifts SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  /** Soft delete; people on it fall back to the workspace default shift. */
  async remove(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(`UPDATE peo_employees SET shift_id = NULL, updated_at = now() WHERE shift_id = $1`, [id]);
    await sql.query(`DELETE FROM peo_shift_assignments WHERE shift_id = $1 AND end_date >= CURRENT_DATE`, [id]);
    await sql.query(`UPDATE peo_shifts SET deleted_at = now() WHERE id = $1`, [id]);
  }

  async members(sql: SqlExecutor, shiftId: string): Promise<ShiftMember[]> {
    return sql.query<ShiftMember>(
      `SELECT e.id,
              trim(e.first_name || ' ' || e.last_name) AS name,
              e.email,
              d.name AS "departmentName",
              e.job_title AS "jobTitle"
         FROM peo_employees e
         LEFT JOIN cfg_options d ON d.id = e.department_id
        WHERE e.shift_id = $1 AND e.deleted_at IS NULL
        ORDER BY lower(e.first_name)`,
      [shiftId],
    );
  }

  async setDefaultShift(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[], shiftId: string | null): Promise<number> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_employees SET shift_id = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL
        RETURNING id`,
      [workspaceId, employeeIds, shiftId],
    );
    return rows.length;
  }

  async insertAssignment(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      shiftId: string;
      startDate: string;
      endDate: string;
      source: 'manual' | 'rotation' | 'swap';
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_shift_assignments
         (id, workspace_id, employee_id, shift_id, start_date, end_date, source, created_by)
       VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8)`,
      [
        randomUUID(),
        input.workspaceId,
        input.employeeId,
        input.shiftId,
        input.startDate,
        input.endDate,
        input.source,
        input.createdBy,
      ],
    );
  }

  /** Remove assignments of one source that overlap a window so a re-run replaces them. */
  async clearAssignments(
    sql: SqlExecutor,
    employeeIds: readonly string[],
    from: string,
    to: string,
    source: 'manual' | 'rotation' | 'swap',
  ): Promise<void> {
    await sql.query(
      `DELETE FROM peo_shift_assignments
        WHERE employee_id = ANY($1::uuid[]) AND source = $4
          AND start_date <= $3::date AND end_date >= $2::date`,
      [employeeIds, from, to, source],
    );
  }

  async assignmentsBetween(
    sql: SqlExecutor,
    workspaceId: string,
    employeeIds: readonly string[] | null,
    from: string,
    to: string,
  ): Promise<AssignmentRow[]> {
    return sql.query<AssignmentRow>(
      `SELECT employee_id AS "employeeId",
              shift_id AS "shiftId",
              to_char(start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(end_date, 'YYYY-MM-DD') AS "endDate",
              source,
              created_at AS "createdAt"
         FROM peo_shift_assignments
        WHERE workspace_id = $1 AND start_date <= $3::date AND end_date >= $2::date
          AND ($4::uuid[] IS NULL OR employee_id = ANY($4::uuid[]))`,
      [workspaceId, from, to, employeeIds],
    );
  }
}
