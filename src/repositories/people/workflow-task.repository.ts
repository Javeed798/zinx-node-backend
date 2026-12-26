import type { FormField } from '../../dtos/people/workflow-task-data.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export const DONE_STATUSES = `('verified', 'completed', 'skipped')`;
/** A dependent task may proceed once its prerequisite is handed in, not only once HR verified it. */
export const SATISFIES_DEPENDENCY = `('submitted', 'verified', 'completed', 'skipped')`;

export type TaskRow = {
  id: string;
  workflowId: string;
  position: number;
  name: string;
  description: string | null;
  taskType: string;
  isRequired: boolean;
  assigneeRole: string;
  assigneeEmployeeId: string | null;
  assigneeName: string | null;
  assigneeUserId: string | null;
  requiresReview: boolean;
  status: string;
  dueDate: string | null;
  isOverdue: boolean;
  estimatedMinutes: number | null;
  instructions: string | null;
  externalUrl: string | null;
  formFields: FormField[] | null;
  dependsOnTaskId: string | null;
  dependsOnName: string | null;
  /** True while the task it depends on is not finished. */
  blocked: boolean;
  data: Record<string, unknown> | null;
  submissionNotes: string | null;
  reviewerNotes: string | null;
  reviewedAt: Date | null;
  startedAt: Date | null;
  submittedAt: Date | null;
  completedAt: Date | null;
  commentCount: number;
  documentCount: number;
  /** Policy or course this task completes against (own link, else the template task's). */
  linkKind: 'policy' | 'course' | null;
  linkId: string | null;
  linkTitle: string | null;
};

export type TaskContext = TaskRow & {
  kind: string;
  workflowStatus: string;
  organizationId: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeUserId: string | null;
  managerEmployeeId: string | null;
  managerUserId: string | null;
};

export type TaskPatch = {
  status?: string;
  data?: Record<string, unknown> | null;
  submissionNotes?: string | null;
  reviewerNotes?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  startedAt?: Date | null;
  submittedAt?: Date | null;
  completedAt?: Date | null;
  assigneeEmployeeId?: string | null;
  assigneeRole?: string;
  dueDate?: string | null;
};

const COLUMN_BY_FIELD: Record<keyof TaskPatch, string> = {
  status: 'status',
  data: 'data',
  submissionNotes: 'submission_notes',
  reviewerNotes: 'reviewer_notes',
  reviewedBy: 'reviewed_by',
  reviewedAt: 'reviewed_at',
  startedAt: 'started_at',
  submittedAt: 'submitted_at',
  completedAt: 'completed_at',
  assigneeEmployeeId: 'assignee_employee_id',
  assigneeRole: 'assignee_role',
  dueDate: 'due_date',
};

const SELECT = `
  SELECT t.id,
         t.workflow_id AS "workflowId",
         t.position,
         t.name,
         t.description,
         t.task_type AS "taskType",
         t.is_required AS "isRequired",
         t.assignee_role AS "assigneeRole",
         t.assignee_employee_id AS "assigneeEmployeeId",
         CASE WHEN a.id IS NULL THEN NULL ELSE a.first_name || ' ' || a.last_name END AS "assigneeName",
         a.user_id AS "assigneeUserId",
         t.requires_review AS "requiresReview",
         t.status,
         to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate",
         (t.due_date IS NOT NULL AND t.due_date < current_date AND t.status NOT IN ${DONE_STATUSES}) AS "isOverdue",
         t.estimated_minutes AS "estimatedMinutes",
         t.instructions,
         t.external_url AS "externalUrl",
         t.form_fields AS "formFields",
         t.depends_on_task_id AS "dependsOnTaskId",
         dep.name AS "dependsOnName",
         (dep.id IS NOT NULL AND dep.status NOT IN ${SATISFIES_DEPENDENCY}) AS blocked,
         t.data,
         t.submission_notes AS "submissionNotes",
         t.reviewer_notes AS "reviewerNotes",
         t.reviewed_at AS "reviewedAt",
         t.started_at AS "startedAt",
         t.submitted_at AS "submittedAt",
         t.completed_at AS "completedAt",
         (SELECT count(*)::int FROM peo_workflow_task_comments c WHERE c.task_id = t.id) AS "commentCount",
         (SELECT count(*)::int FROM peo_documents d WHERE d.workflow_task_id = t.id AND d.deleted_at IS NULL
             AND d.current_version > 0) AS "documentCount",
         coalesce(t.link_kind, tt.link_kind) AS "linkKind",
         coalesce(t.link_id, tt.link_id) AS "linkId",
         CASE coalesce(t.link_kind, tt.link_kind)
           WHEN 'policy' THEN (SELECT p.title FROM peo_policies p WHERE p.id = coalesce(t.link_id, tt.link_id))
           WHEN 'course' THEN (SELECT c.title FROM peo_learning_courses c WHERE c.id = coalesce(t.link_id, tt.link_id))
         END AS "linkTitle"
    FROM peo_workflow_tasks t
    LEFT JOIN peo_employees a ON a.id = t.assignee_employee_id
    LEFT JOIN peo_workflow_tasks dep ON dep.id = t.depends_on_task_id
    LEFT JOIN peo_workflow_template_tasks tt ON tt.id = t.template_task_id`;

export type CommentRow = {
  id: string;
  taskId: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: Date;
};

export type NewTask = {
  id: string;
  workflowId: string;
  templateTaskId: string | null;
  position: number;
  name: string;
  description: string | null;
  taskType: string;
  isRequired: boolean;
  assigneeRole: string;
  requiresReview: boolean;
  dueDate: string | null;
  estimatedMinutes: number | null;
  instructions: string | null;
  externalUrl: string | null;
  formFields: FormField[] | null;
  dependsOnTaskId: string | null;
};

export class WorkflowTaskRepository {
  async listByWorkflow(tx: SqlExecutor, workflowId: string): Promise<TaskRow[]> {
    return tx.query<TaskRow>(`${SELECT} WHERE t.workflow_id = $1 ORDER BY t.position`, [workflowId]);
  }

  async insert(tx: SqlExecutor, task: NewTask): Promise<void> {
    await tx.query(
      `INSERT INTO peo_workflow_tasks
         (id, workflow_id, template_task_id, position, name, description, task_type, is_required,
          assignee_role, requires_review, due_date, estimated_minutes, instructions, external_url,
          form_fields, depends_on_task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        task.id,
        task.workflowId,
        task.templateTaskId,
        task.position,
        task.name,
        task.description,
        task.taskType,
        task.isRequired,
        task.assigneeRole,
        task.requiresReview,
        task.dueDate,
        task.estimatedMinutes,
        task.instructions,
        task.externalUrl,
        task.formFields && task.formFields.length > 0 ? JSON.stringify(task.formFields) : null,
        task.dependsOnTaskId,
      ],
    );
  }

  async findContext(tx: SqlExecutor, workspaceId: string, kind: string, taskId: string): Promise<TaskContext | null> {
    const rows = await tx.query<TaskContext>(
      `${SELECT.replace(
        'FROM peo_workflow_tasks t',
        `, w.kind, w.status AS "workflowStatus", w.organization_id AS "organizationId",
           w.workspace_id AS "workspaceId", w.employee_id AS "employeeId",
           emp.first_name || ' ' || emp.last_name AS "employeeName",
           emp.user_id AS "employeeUserId", emp.manager_id AS "managerEmployeeId",
           mgr.user_id AS "managerUserId"
         FROM peo_workflow_tasks t
         JOIN peo_workflows w ON w.id = t.workflow_id AND w.deleted_at IS NULL
         JOIN peo_employees emp ON emp.id = w.employee_id
         LEFT JOIN peo_employees mgr ON mgr.id = emp.manager_id AND mgr.deleted_at IS NULL`,
      )}
        WHERE t.id = $1 AND w.workspace_id = $2 AND w.kind = $3`,
      [taskId, workspaceId, kind],
    );
    return rows[0] ?? null;
  }

  async patch(tx: SqlExecutor, id: string, patch: TaskPatch): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [field, column] of Object.entries(COLUMN_BY_FIELD) as [keyof TaskPatch, string][]) {
      const value = patch[field];
      if (value === undefined) continue;
      params.push(field === 'data' && value !== null ? JSON.stringify(value) : value);
      sets.push(`${column} = $${params.length}`);
    }
    if (sets.length === 0) return;
    await tx.query(`UPDATE peo_workflow_tasks SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  async counts(tx: SqlExecutor, workflowId: string) {
    const rows = await tx.query<{ total: number; done: number; requiredTotal: number; requiredDone: number; started: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status IN ${DONE_STATUSES})::int AS done,
              count(*) FILTER (WHERE is_required)::int AS "requiredTotal",
              count(*) FILTER (WHERE is_required AND status IN ${DONE_STATUSES})::int AS "requiredDone",
              count(*) FILTER (WHERE status <> 'pending')::int AS started
         FROM peo_workflow_tasks WHERE workflow_id = $1`,
      [workflowId],
    );
    return rows[0] ?? { total: 0, done: 0, requiredTotal: 0, requiredDone: 0, started: 0 };
  }

  /** Marks every unfinished task as completed (HR force-completes a process). */
  async completeOpen(tx: SqlExecutor, workflowId: string): Promise<void> {
    await tx.query(
      `UPDATE peo_workflow_tasks
          SET status = 'completed', completed_at = now(), updated_at = now()
        WHERE workflow_id = $1 AND status NOT IN ${DONE_STATUSES}`,
      [workflowId],
    );
  }

  async comments(tx: SqlExecutor, taskId: string): Promise<CommentRow[]> {
    return tx.query<CommentRow>(
      `SELECT c.id, c.task_id AS "taskId", c.author_id AS "authorId",
              COALESCE(NULLIF(trim(u.first_name || ' ' || u.last_name), ''), u.email) AS "authorName",
              c.body, c.created_at AS "createdAt"
         FROM peo_workflow_task_comments c
         JOIN core_users u ON u.id = c.author_id
        WHERE c.task_id = $1 ORDER BY c.created_at`,
      [taskId],
    );
  }

  async addComment(tx: SqlExecutor, input: { id: string; taskId: string; authorId: string; body: string }): Promise<void> {
    await tx.query(
      `INSERT INTO peo_workflow_task_comments (id, task_id, author_id, body) VALUES ($1, $2, $3, $4)`,
      [input.id, input.taskId, input.authorId, input.body],
    );
  }

  /** Open tasks due within a day (or overdue) that were not pinged in the last 20 hours. */
  async reminderCandidates(tx: SqlExecutor, workspaceId: string): Promise<ReminderCandidate[]> {
    return tx.query<ReminderCandidate>(
      `SELECT t.id AS "taskId", t.name AS "taskName", t.assignee_role AS "assigneeRole",
              t.assignee_employee_id AS "assigneeEmployeeId", to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate",
              (t.due_date < current_date) AS overdue,
              w.id AS "workflowId", w.kind, w.organization_id AS "organizationId",
              emp.first_name || ' ' || emp.last_name AS "employeeName", emp.user_id AS "employeeUserId",
              mgr.user_id AS "managerUserId", asg.user_id AS "assigneeUserId"
         FROM peo_workflow_tasks t
         JOIN peo_workflows w ON w.id = t.workflow_id AND w.deleted_at IS NULL
          AND w.status IN ('pending', 'in_progress', 'overdue')
         JOIN peo_employees emp ON emp.id = w.employee_id
         LEFT JOIN peo_employees mgr ON mgr.id = emp.manager_id AND mgr.deleted_at IS NULL
         LEFT JOIN peo_employees asg ON asg.id = t.assignee_employee_id
        WHERE w.workspace_id = $1
          AND t.status IN ('pending', 'in_progress', 'rejected')
          AND t.due_date IS NOT NULL AND t.due_date <= current_date + 1
          AND (t.last_reminded_at IS NULL OR t.last_reminded_at < now() - interval '20 hours')
          AND (t.depends_on_task_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM peo_workflow_tasks d
                 WHERE d.id = t.depends_on_task_id AND d.status NOT IN ${SATISFIES_DEPENDENCY}))`,
      [workspaceId],
    );
  }

  async markReminded(tx: SqlExecutor, taskIds: readonly string[]): Promise<void> {
    if (taskIds.length === 0) return;
    await tx.query(`UPDATE peo_workflow_tasks SET last_reminded_at = now() WHERE id = ANY($1::uuid[])`, [taskIds]);
  }

  /** Workflows past due that are not yet flagged overdue in storage. */
  async overdueWorkflows(tx: SqlExecutor, workspaceId: string) {
    return tx.query<{ id: string; kind: string; organizationId: string; employeeName: string; employeeUserId: string | null }>(
      `SELECT w.id, w.kind, w.organization_id AS "organizationId",
              e.first_name || ' ' || e.last_name AS "employeeName", e.user_id AS "employeeUserId"
         FROM peo_workflows w JOIN peo_employees e ON e.id = w.employee_id
        WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
          AND w.status IN ('pending', 'in_progress') AND w.due_date < current_date`,
      [workspaceId],
    );
  }
}

export type ReminderCandidate = {
  taskId: string;
  taskName: string;
  assigneeRole: string;
  assigneeEmployeeId: string | null;
  dueDate: string;
  overdue: boolean;
  workflowId: string;
  kind: string;
  organizationId: string;
  employeeName: string;
  employeeUserId: string | null;
  managerUserId: string | null;
  assigneeUserId: string | null;
};
