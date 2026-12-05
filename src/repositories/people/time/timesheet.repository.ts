import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';

import { orm } from '../../../database/orm.js';
import type { PageQuery } from '../../../http/page.js';
import { ProjectRecord } from '../../../persistence/project.record.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type SheetRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  avatarUrl: string | null;
  weekStart: string;
  status: string;
  notes: string | null;
  submittedAt: Date | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  totalMinutes: number;
  billableMinutes: number;
  entryCount: number;
};

export type EntryRow = {
  id: string;
  timesheetId: string;
  employeeId: string;
  entryDate: string;
  minutes: number;
  description: string | null;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  taskName: string | null;
  billable: boolean;
  hourlyRate: number | null;
};

export type EntryWrite = {
  entryDate?: string;
  minutes?: number;
  description?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  taskName?: string | null;
  billable?: boolean;
  hourlyRate?: number | null;
};

export type TaskOption = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  projectCode: string;
};

export type TimeReportRow = {
  key: string;
  label: string;
  totalMinutes: number;
  billableMinutes: number;
  billableAmount: number;
  entryCount: number;
};

const SHEET_SELECT = `
  SELECT t.id,
         t.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         e.avatar_url AS "avatarUrl",
         to_char(t.week_start, 'YYYY-MM-DD') AS "weekStart",
         t.status,
         t.notes,
         t.submitted_at AS "submittedAt",
         t.reviewed_at AS "reviewedAt",
         t.review_note AS "reviewNote",
         coalesce(x.total, 0) AS "totalMinutes",
         coalesce(x.billable, 0) AS "billableMinutes",
         coalesce(x.cnt, 0) AS "entryCount"
    FROM peo_timesheets t
    JOIN peo_employees e ON e.id = t.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id
    LEFT JOIN LATERAL (
      SELECT sum(en.minutes)::int AS total,
             (sum(en.minutes) FILTER (WHERE en.billable))::int AS billable,
             count(*)::int AS cnt
        FROM peo_timesheet_entries en WHERE en.timesheet_id = t.id
    ) x ON true`;

const ENTRY_SELECT = `
  SELECT en.id,
         en.timesheet_id AS "timesheetId",
         en.employee_id AS "employeeId",
         to_char(en.entry_date, 'YYYY-MM-DD') AS "entryDate",
         en.minutes,
         en.description,
         en.project_id AS "projectId",
         p.name AS "projectName",
         en.task_id AS "taskId",
         coalesce(t.name, en.task_name) AS "taskName",
         en.billable,
         en.hourly_rate::float8 AS "hourlyRate"
    FROM peo_timesheet_entries en
    LEFT JOIN prj_projects p ON p.id = en.project_id
    LEFT JOIN prj_tasks t ON t.id = en.task_id`;

const ENTRY_COLUMN: Record<keyof EntryWrite, string> = {
  entryDate: 'entry_date',
  minutes: 'minutes',
  description: 'description',
  projectId: 'project_id',
  taskId: 'task_id',
  taskName: 'task_name',
  billable: 'billable',
  hourlyRate: 'hourly_rate',
};

export class TimesheetRepository {
  async findSheet(sql: SqlExecutor, workspaceId: string, employeeId: string, weekStart: string): Promise<SheetRow | null> {
    const rows = await sql.query<SheetRow>(
      `${SHEET_SELECT} WHERE t.workspace_id = $1 AND t.employee_id = $2 AND t.week_start = $3::date`,
      [workspaceId, employeeId, weekStart],
    );
    return rows[0] ?? null;
  }

  async findSheetById(sql: SqlExecutor, workspaceId: string, id: string): Promise<SheetRow | null> {
    const rows = await sql.query<SheetRow>(`${SHEET_SELECT} WHERE t.workspace_id = $1 AND t.id = $2`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  /** Returns the sheet id, creating the draft on first use. */
  async ensureSheet(sql: SqlExecutor, workspaceId: string, employeeId: string, weekStart: string): Promise<string> {
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO peo_timesheets (id, workspace_id, employee_id, week_start)
       VALUES ($1, $2, $3, $4::date)
       ON CONFLICT (employee_id, week_start) DO UPDATE SET updated_at = peo_timesheets.updated_at
       RETURNING id`,
      [randomUUID(), workspaceId, employeeId, weekStart],
    );
    return rows[0]!.id;
  }

  async listSheets(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ids: readonly string[] | null; status?: string; employeeId?: string; from?: string; to?: string },
    page: PageQuery,
  ): Promise<{ items: SheetRow[]; total: number }> {
    const where = `
      WHERE t.workspace_id = $1
        AND ($2::uuid[] IS NULL OR t.employee_id = ANY($2::uuid[]))
        AND ($3::text IS NULL OR t.status = $3)
        AND ($4::uuid IS NULL OR t.employee_id = $4)
        AND ($5::date IS NULL OR t.week_start >= $5::date)
        AND ($6::date IS NULL OR t.week_start <= $6::date)`;
    const params = [
      workspaceId,
      filter.ids,
      filter.status ?? null,
      filter.employeeId ?? null,
      filter.from ?? null,
      filter.to ?? null,
    ];
    const items = await sql.query<SheetRow>(
      `${SHEET_SELECT} ${where}
        ORDER BY (t.status = 'submitted') DESC, t.week_start DESC, lower(e.first_name)
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_timesheets t ${where}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async entriesFor(sql: SqlExecutor, sheetIds: readonly string[]): Promise<EntryRow[]> {
    if (sheetIds.length === 0) return [];
    return sql.query<EntryRow>(
      `${ENTRY_SELECT} WHERE en.timesheet_id = ANY($1::uuid[]) ORDER BY en.entry_date, en.created_at`,
      [sheetIds],
    );
  }

  async findEntry(sql: SqlExecutor, workspaceId: string, id: string): Promise<EntryRow | null> {
    const rows = await sql.query<EntryRow>(`${ENTRY_SELECT} WHERE en.workspace_id = $1 AND en.id = $2`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async insertEntry(
    sql: SqlExecutor,
    input: { workspaceId: string; timesheetId: string; employeeId: string } & Required<Pick<EntryWrite, 'entryDate' | 'minutes'>> & EntryWrite,
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_timesheet_entries
         (id, workspace_id, timesheet_id, employee_id, entry_date, minutes, description, project_id, task_id,
          task_name, billable, hourly_rate)
       VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        input.workspaceId,
        input.timesheetId,
        input.employeeId,
        input.entryDate,
        input.minutes,
        input.description ?? null,
        input.projectId ?? null,
        input.taskId ?? null,
        input.taskName ?? null,
        input.billable ?? false,
        input.hourlyRate ?? null,
      ],
    );
    return id;
  }

  async updateEntry(sql: SqlExecutor, id: string, values: EntryWrite): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [key, value] of Object.entries(values) as [keyof EntryWrite, unknown][]) {
      if (value === undefined) continue;
      params.push(value);
      sets.push(`${ENTRY_COLUMN[key]} = $${params.length}${key === 'entryDate' ? '::date' : ''}`);
    }
    if (sets.length === 0) return;
    await sql.query(`UPDATE peo_timesheet_entries SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  async deleteEntry(sql: SqlExecutor, id: string): Promise<void> {
    await sql.query(`DELETE FROM peo_timesheet_entries WHERE id = $1`, [id]);
  }

  async setStatus(
    sql: SqlExecutor,
    id: string,
    status: 'draft' | 'submitted' | 'approved' | 'rejected',
    reviewerUserId: string | null,
    note: string | null,
  ): Promise<void> {
    await sql.query(
      `UPDATE peo_timesheets
          SET status = $2,
              submitted_at = CASE WHEN $2 = 'submitted' THEN now()
                                  WHEN $2 = 'draft' THEN NULL ELSE submitted_at END,
              reviewed_by = CASE WHEN $2 IN ('approved', 'rejected') THEN $3::uuid END,
              reviewed_at = CASE WHEN $2 IN ('approved', 'rejected') THEN now() END,
              review_note = CASE WHEN $2 IN ('approved', 'rejected') THEN $4 END,
              updated_at = now()
        WHERE id = $1`,
      [id, status, reviewerUserId, note],
    );
  }

  async setNotes(sql: SqlExecutor, id: string, notes: string | null): Promise<void> {
    await sql.query(`UPDATE peo_timesheets SET notes = $2, updated_at = now() WHERE id = $1`, [id, notes]);
  }

  /** Minutes the employee actually clocked, per day, to compare against logged time. */
  async attendanceMinutes(
    sql: SqlExecutor,
    employeeId: string,
    from: string,
    to: string,
  ): Promise<{ date: string; minutes: number }[]> {
    return sql.query<{ date: string; minutes: number }>(
      `SELECT to_char(work_date, 'YYYY-MM-DD') AS date, (total_worked_seconds / 60)::int AS minutes
         FROM peo_attendance_records
        WHERE employee_id = $1 AND work_date BETWEEN $2::date AND $3::date`,
      [employeeId, from, to],
    );
  }

  async taskOptions(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string | null,
    allTasks: boolean,
    search: string | null,
  ): Promise<TaskOption[]> {
    return sql.query<TaskOption>(
      `SELECT t.id, t.name, p.id AS "projectId", p.name AS "projectName", p.code AS "projectCode"
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id AND p.deleted_at IS NULL
        WHERE p.workspace_id = $1 AND t.deleted_at IS NULL
          AND ($3::boolean OR t.assignee_id = $2)
          AND ($4::text IS NULL OR t.name ILIKE $4 OR p.name ILIKE $4)
        ORDER BY p.name, t.name
        LIMIT 100`,
      [workspaceId, userId, allTasks, search],
    );
  }

  async findTask(sql: SqlExecutor, workspaceId: string, taskId: string): Promise<TaskOption | null> {
    const rows = await sql.query<TaskOption>(
      `SELECT t.id, t.name, p.id AS "projectId", p.name AS "projectName", p.code AS "projectCode"
         FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id AND p.deleted_at IS NULL
        WHERE p.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`,
      [workspaceId, taskId],
    );
    return rows[0] ?? null;
  }

  async projectExists(sql: SqlExecutor, workspaceId: string, projectId: string): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok FROM prj_projects WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, projectId],
    // );
    return orm().exists(ProjectRecord, {
      where: { workspaceId, id: projectId, deletedAt: IsNull() },
    });
  }

  async report(
    sql: SqlExecutor,
    workspaceId: string,
    ids: readonly string[] | null,
    groupBy: 'employee' | 'project' | 'task',
    from: string,
    to: string,
    status: string | null,
  ): Promise<TimeReportRow[]> {
    const keyExpr =
      groupBy === 'employee'
        ? `en.employee_id::text`
        : groupBy === 'project'
          ? `coalesce(en.project_id::text, 'none')`
          : `coalesce(en.task_id::text, 'text:' || coalesce(lower(en.task_name), 'none'))`;
    const labelExpr =
      groupBy === 'employee'
        ? `trim(e.first_name || ' ' || e.last_name)`
        : groupBy === 'project'
          ? `coalesce(p.name, 'No project')`
          : `coalesce(t.name, en.task_name, 'No task')`;
    return sql.query<TimeReportRow>(
      `SELECT ${keyExpr} AS key,
              min(${labelExpr}) AS label,
              sum(en.minutes)::int AS "totalMinutes",
              coalesce(sum(en.minutes) FILTER (WHERE en.billable), 0)::int AS "billableMinutes",
              coalesce(sum(en.minutes / 60.0 * coalesce(en.hourly_rate, 0)) FILTER (WHERE en.billable), 0)::float8
                AS "billableAmount",
              count(*)::int AS "entryCount"
         FROM peo_timesheet_entries en
         JOIN peo_timesheets ts ON ts.id = en.timesheet_id
         JOIN peo_employees e ON e.id = en.employee_id
         LEFT JOIN prj_projects p ON p.id = en.project_id
         LEFT JOIN prj_tasks t ON t.id = en.task_id
        WHERE en.workspace_id = $1 AND en.entry_date BETWEEN $3::date AND $4::date
          AND ($2::uuid[] IS NULL OR en.employee_id = ANY($2::uuid[]))
          AND (CASE WHEN $5::text IS NULL THEN ts.status <> 'draft' ELSE ts.status = $5 END)
        GROUP BY 1
        ORDER BY sum(en.minutes) DESC
        LIMIT 200`,
      [workspaceId, ids, from, to, status],
    );
  }
}
