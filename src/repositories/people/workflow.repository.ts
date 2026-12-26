import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import type { ListWorkflowsQuery } from '../../dtos/people/workflow.schema.js';
import type { PageQuery } from '../../http/page.js';
import { PeoWorkflowTemplateRecord } from '../../persistence/peo-workflow-template.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type WorkflowRow = {
  id: string;
  organizationId: string;
  workspaceId: string;
  kind: string;
  employeeId: string;
  employeeName: string;
  employeeEmail: string;
  employeeJobTitle: string;
  departmentName: string | null;
  employeeUserId: string | null;
  managerEmployeeId: string | null;
  managerUserId: string | null;
  managerName: string | null;
  templateId: string | null;
  templateName: string;
  /** Effective status: `overdue` is derived from the due date while open. */
  status: string;
  startDate: string;
  dueDate: string;
  completedAt: Date | null;
  separationType: string | null;
  separationReason: string | null;
  lastWorkingDay: string | null;
  /** Offboarding: the status the employee gets on exit, when and what the exit did. */
  exitStatus: string | null;
  exitAppliedAt: Date | null;
  exitReport: unknown;
  employeeStatus: string;
  totalTasks: number;
  doneTasks: number;
  progress: number;
  notes: string | null;
  startedBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type WorkflowEmployee = {
  id: string;
  userId: string | null;
  name: string;
  status: string;
  joinDate: string;
  leaveDate: string | null;
  managerId: string | null;
  managerUserId: string | null;
};

export type WorkflowWrite = {
  notes?: string | null;
  dueDate?: string;
  separationType?: string | null;
  separationReason?: string | null;
  lastWorkingDay?: string | null;
};

export const OPEN_STATUSES = `('pending', 'in_progress', 'overdue')`;

const SELECT = `
  SELECT w.id,
         w.organization_id AS "organizationId",
         w.workspace_id AS "workspaceId",
         w.kind,
         w.employee_id AS "employeeId",
         e.first_name || ' ' || e.last_name AS "employeeName",
         e.email AS "employeeEmail",
         e.job_title AS "employeeJobTitle",
         d.name AS "departmentName",
         e.user_id AS "employeeUserId",
         e.manager_id AS "managerEmployeeId",
         m.user_id AS "managerUserId",
         CASE WHEN m.id IS NULL THEN NULL ELSE m.first_name || ' ' || m.last_name END AS "managerName",
         w.template_id AS "templateId",
         w.template_name AS "templateName",
         CASE WHEN w.status IN ('pending', 'in_progress') AND w.due_date < current_date
              THEN 'overdue' ELSE w.status END AS status,
         to_char(w.start_date, 'YYYY-MM-DD') AS "startDate",
         to_char(w.due_date, 'YYYY-MM-DD') AS "dueDate",
         w.completed_at AS "completedAt",
         w.separation_type AS "separationType",
         w.separation_reason AS "separationReason",
         to_char(w.last_working_day, 'YYYY-MM-DD') AS "lastWorkingDay",
         w.exit_status AS "exitStatus",
         w.exit_applied_at AS "exitAppliedAt",
         w.exit_report AS "exitReport",
         e.status AS "employeeStatus",
         w.total_tasks AS "totalTasks",
         w.done_tasks AS "doneTasks",
         w.progress,
         w.notes,
         w.started_by AS "startedBy",
         w.created_at AS "createdAt",
         w.updated_at AS "updatedAt"
    FROM peo_workflows w
    JOIN peo_employees e ON e.id = w.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id
    LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL`;

export type WorkflowFilter = ListWorkflowsQuery & {
  /** Restrict to direct reports of this employee (manager view). */
  managerEmployeeId?: string;
};

export class WorkflowRepository {
  private where(workspaceId: string, kind: string, filter: WorkflowFilter): { sql: string; params: unknown[] } {
    const params: unknown[] = [workspaceId, kind];
    const clauses = ['w.workspace_id = $1', 'w.kind = $2', 'w.deleted_at IS NULL'];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      clauses.push(clause.replace('?', `$${params.length}`));
    };
    if (filter.status === 'overdue') {
      clauses.push(`w.status IN ('pending', 'in_progress', 'overdue') AND w.due_date < current_date`);
    } else if (filter.status === 'pending' || filter.status === 'in_progress') {
      add(`w.status = ?`, filter.status);
      clauses.push(`w.due_date >= current_date`);
    } else if (filter.status !== undefined) {
      add(`w.status = ?`, filter.status);
    }
    if (filter.overdue === 'true' && filter.status === undefined) {
      clauses.push(`w.status IN ('pending', 'in_progress', 'overdue') AND w.due_date < current_date`);
    }
    if (filter.employeeId) add(`w.employee_id = ?`, filter.employeeId);
    if (filter.templateId) add(`w.template_id = ?`, filter.templateId);
    if (filter.managerEmployeeId) add(`e.manager_id = ?`, filter.managerEmployeeId);
    if (filter.search) {
      params.push(`%${filter.search.replace(/[%_\\]/g, '\\$&')}%`);
      const n = params.length;
      clauses.push(`(e.first_name || ' ' || e.last_name ILIKE $${n} OR e.email ILIKE $${n})`);
    }
    return { sql: clauses.join(' AND '), params };
  }

  async list(
    tx: SqlExecutor,
    workspaceId: string,
    kind: string,
    filter: WorkflowFilter,
    page: PageQuery,
  ): Promise<{ items: WorkflowRow[]; total: number }> {
    const { sql, params } = this.where(workspaceId, kind, filter);
    const totals = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM peo_workflows w JOIN peo_employees e ON e.id = w.employee_id WHERE ${sql}`,
      params,
    );
    const items = await tx.query<WorkflowRow>(
      `${SELECT} WHERE ${sql} ORDER BY w.created_at DESC, w.id LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    return { items, total: totals[0]?.n ?? 0 };
  }

  /** Everything matching the filter (CSV export). */
  async all(tx: SqlExecutor, workspaceId: string, kind: string, filter: WorkflowFilter): Promise<WorkflowRow[]> {
    const { sql, params } = this.where(workspaceId, kind, filter);
    return tx.query<WorkflowRow>(`${SELECT} WHERE ${sql} ORDER BY w.created_at DESC, w.id LIMIT 5000`, params);
  }

  async find(tx: SqlExecutor, workspaceId: string, kind: string, id: string): Promise<WorkflowRow | null> {
    const rows = await tx.query<WorkflowRow>(
      `${SELECT} WHERE w.id = $1 AND w.workspace_id = $2 AND w.kind = $3 AND w.deleted_at IS NULL`,
      [id, workspaceId, kind],
    );
    return rows[0] ?? null;
  }

  /** The employee's current process: the open one, else the most recent. */
  async findForEmployee(tx: SqlExecutor, workspaceId: string, kind: string, employeeId: string): Promise<WorkflowRow | null> {
    const rows = await tx.query<WorkflowRow>(
      `${SELECT}
        WHERE w.workspace_id = $1 AND w.kind = $2 AND w.employee_id = $3 AND w.deleted_at IS NULL
          AND w.status <> 'cancelled'
        ORDER BY (w.status IN ${OPEN_STATUSES}) DESC, w.created_at DESC
        LIMIT 1`,
      [workspaceId, kind, employeeId],
    );
    return rows[0] ?? null;
  }

  async hasOpen(tx: SqlExecutor, employeeId: string, kind: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM peo_workflows
        WHERE employee_id = $1 AND kind = $2 AND status IN ${OPEN_STATUSES} AND deleted_at IS NULL LIMIT 1`,
      [employeeId, kind],
    );
    return rows.length > 0;
  }

  async insert(
    tx: SqlExecutor,
    input: {
      id: string;
      organizationId: string;
      workspaceId: string;
      kind: string;
      employeeId: string;
      templateId: string;
      templateName: string;
      startDate: string;
      dueDate: string;
      separationType: string | null;
      separationReason: string | null;
      lastWorkingDay: string | null;
      notes: string | null;
      startedBy: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO peo_workflows
         (id, organization_id, workspace_id, employee_id, template_id, template_name, kind,
          start_date, due_date, separation_type, separation_reason, last_working_day, notes, started_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        input.id,
        input.organizationId,
        input.workspaceId,
        input.employeeId,
        input.templateId,
        input.templateName,
        input.kind,
        input.startDate,
        input.dueDate,
        input.separationType,
        input.separationReason,
        input.lastWorkingDay,
        input.notes,
        input.startedBy,
      ],
    );
  }

  async update(tx: SqlExecutor, id: string, values: WorkflowWrite): Promise<void> {
    const map: Record<keyof WorkflowWrite, string> = {
      notes: 'notes',
      dueDate: 'due_date',
      separationType: 'separation_type',
      separationReason: 'separation_reason',
      lastWorkingDay: 'last_working_day',
    };
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [field, column] of Object.entries(map) as [keyof WorkflowWrite, string][]) {
      const value = values[field];
      if (value === undefined) continue;
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
    if (sets.length === 0) return;
    await tx.query(`UPDATE peo_workflows SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  async setProgress(
    tx: SqlExecutor,
    id: string,
    input: { status: string; total: number; done: number; progress: number; completedBy: string | null },
  ): Promise<void> {
    await tx.query(
      `UPDATE peo_workflows
          SET status = $2, total_tasks = $3, done_tasks = $4, progress = $5,
              completed_at = CASE WHEN $2 = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END,
              completed_by = CASE WHEN $2 = 'completed' THEN COALESCE(completed_by, $6::uuid) ELSE NULL END,
              updated_at = now()
        WHERE id = $1`,
      [id, input.status, input.total, input.done, input.progress, input.completedBy],
    );
  }

  async setStatus(tx: SqlExecutor, id: string, status: 'cancelled' | 'overdue'): Promise<void> {
    await tx.query(`UPDATE peo_workflows SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
  }

  async softDelete(tx: SqlExecutor, id: string): Promise<void> {
    await tx.query(`UPDATE peo_workflows SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
    await tx.query(
      `UPDATE peo_documents SET deleted_at = now(), updated_at = now() WHERE workflow_id = $1 AND deleted_at IS NULL`,
      [id],
    );
  }

  async employee(tx: SqlExecutor, workspaceId: string, id: string): Promise<WorkflowEmployee | null> {
    const rows = await tx.query<WorkflowEmployee>(
      `SELECT e.id, e.user_id AS "userId", e.first_name || ' ' || e.last_name AS name, e.status,
              to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate",
              to_char(e.leave_date, 'YYYY-MM-DD') AS "leaveDate",
              e.manager_id AS "managerId", m.user_id AS "managerUserId"
         FROM peo_employees e
         LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL
        WHERE e.id = $1 AND e.workspace_id = $2 AND e.deleted_at IS NULL`,
      [id, workspaceId],
    );
    return rows[0] ?? null;
  }

  /** Onboarding completion: employee may sign in. */
  async markEmployeeActive(tx: SqlExecutor, workspaceId: string, employeeId: string): Promise<string | null> {
    const rows = await tx.query<{ userId: string | null }>(
      `UPDATE peo_employees SET status = 'active', updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING user_id AS "userId"`,
      [employeeId, workspaceId],
    );
    const userId = rows[0]?.userId ?? null;
    if (userId !== null) {
      await tx.query(
        `UPDATE core_users SET login_enabled = true, must_change_password = must_change_password OR NOT login_enabled, updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL`,
        [userId],
      );
    }
    return userId;
  }

  /** Offboarding completion: the person has left. */
  async markEmployeeLeft(
    tx: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    input: { status: string; leaveDate: string },
  ): Promise<void> {
    await tx.query(
      `UPDATE peo_employees SET status = $3, leave_date = $4, updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [employeeId, workspaceId, input.status, input.leaveDate],
    );
  }

  /** Default template for auto-assigning onboarding to a new joiner. */
  async defaultTemplateId(tx: SqlExecutor, workspaceId: string, kind: string): Promise<string | null> {
    // const rows = await tx.query<{ id: string }>(
    //   `SELECT id FROM peo_workflow_templates
    //     WHERE workspace_id = $1 AND kind = $2 AND is_active AND deleted_at IS NULL
    //     ORDER BY is_default DESC, auto_assign DESC, created_at LIMIT 1`,
    //   [workspaceId, kind],
    // );
    // Read through the caller's transaction so templates seeded in it are visible.
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM peo_workflow_templates
        WHERE workspace_id = $1 AND kind = $2 AND is_active AND deleted_at IS NULL
        ORDER BY is_default DESC, auto_assign DESC, created_at LIMIT 1`,
      [workspaceId, kind],
    );
    if (rows.length > 0) return rows[0]!.id;
    const row = await orm().findOne(PeoWorkflowTemplateRecord, {
      where: { workspaceId, kind, isActive: true, deletedAt: IsNull() },
      order: { isDefault: 'DESC', autoAssign: 'DESC', createdAt: 'ASC' },
    });
    return row?.id ?? null;
  }

  async stats(tx: SqlExecutor, workspaceId: string, kind: string, managerEmployeeId?: string) {
    const rows = await tx.query<{ active: number; completed: number; overdue: number; avgProgress: number }>(
      `SELECT count(*) FILTER (WHERE w.status IN ('pending', 'in_progress', 'overdue'))::int AS active,
              count(*) FILTER (WHERE w.status = 'completed')::int AS completed,
              count(*) FILTER (WHERE w.status IN ('pending', 'in_progress', 'overdue') AND w.due_date < current_date)::int AS overdue,
              COALESCE(round(avg(w.progress) FILTER (WHERE w.status IN ('pending', 'in_progress', 'overdue'))), 0)::int AS "avgProgress"
         FROM peo_workflows w JOIN peo_employees e ON e.id = w.employee_id
        WHERE w.workspace_id = $1 AND w.kind = $2 AND w.deleted_at IS NULL AND w.status <> 'cancelled'
          AND ($3::uuid IS NULL OR e.manager_id = $3)`,
      [workspaceId, kind, managerEmployeeId ?? null],
    );
    return rows[0] ?? { active: 0, completed: 0, overdue: 0, avgProgress: 0 };
  }
}
