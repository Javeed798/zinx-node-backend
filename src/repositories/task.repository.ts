import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import type { PageQuery } from '../http/page.js';
import { ProjectTaskCheckRecord } from '../persistence/project-task-check.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { UserRecord } from '../persistence/user.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type TaskListFilter = {
  parentId: string | null;
  q?: string;
  priorityId?: string;
  assigneeId?: string;
  dueOn?: string;
};

export type TaskRow = {
  id: string;
  projectId: string;
  parentId: string | null;
  name: string;
  description: string | null;
  taskTypeId: string;
  taskTypeName: string;
  taskTypeColor: string | null;
  statusId: string;
  statusName: string;
  statusCode: string;
  statusColor: string | null;
  priorityId: string;
  priorityName: string;
  priorityColor: string | null;
  assigneeId: string | null;
  assigneeFirstName: string | null;
  assigneeLastName: string | null;
  assigneeEmail: string | null;
  assignedBy: string | null;
  assignedByFirstName: string | null;
  assignedByLastName: string | null;
  startOn: string | null;
  dueOn: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  estimateMinutes: number | null;
  blockedReason: string | null;
  position: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  childCount: number;
  childDone: number;
  customFields: Record<string, unknown>;
};

export type CheckRow = {
  id: string;
  taskId: string;
  label: string;
  done: boolean;
  position: number;
};

export type TaskCommentRow = {
  id: string;
  taskId: string;
  authorId: string;
  authorFirstName: string;
  authorLastName: string;
  authorEmail: string;
  body: string;
  createdAt: Date;
};

export type TaskAttachmentRow = {
  id: string;
  taskId: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: string;
  category: string;
  attachedBy: string;
  createdAt: Date;
};

export type TaskActivityRow = {
  kind: string;
  action: string;
  subject: string;
  at: Date;
  detail: string | null;
};

export type TaskCreatorRow = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
};

const TASK_COLUMNS = `
  t.id,
  t.project_id AS "projectId",
  t.parent_id AS "parentId",
  t.name,
  t.description,
  ty.id AS "taskTypeId",
  ty.name AS "taskTypeName",
  ty.color AS "taskTypeColor",
  st.id AS "statusId",
  st.name AS "statusName",
  st.code AS "statusCode",
  st.color AS "statusColor",
  pr.id AS "priorityId",
  pr.name AS "priorityName",
  pr.color AS "priorityColor",
  t.assignee_id AS "assigneeId",
  au.first_name AS "assigneeFirstName",
  au.last_name AS "assigneeLastName",
  au.email AS "assigneeEmail",
  t.assigned_by AS "assignedBy",
  bu.first_name AS "assignedByFirstName",
  bu.last_name AS "assignedByLastName",
  t.start_on::text AS "startOn",
  t.due_on::text AS "dueOn",
  t.started_at AS "startedAt",
  t.completed_at AS "completedAt",
  t.estimate_minutes AS "estimateMinutes",
  t.blocked_reason AS "blockedReason",
  t.custom_fields AS "customFields",
  t.position,
  t.created_by AS "createdBy",
  t.created_at AS "createdAt",
  t.updated_at AS "updatedAt",
  (
    SELECT count(*)::int FROM prj_tasks c
     WHERE c.parent_id = t.id AND c.deleted_at IS NULL
  ) AS "childCount",
  (
    SELECT count(*)::int
      FROM prj_tasks c
      JOIN cfg_options cs ON cs.id = c.status_id
     WHERE c.parent_id = t.id
       AND c.deleted_at IS NULL
       AND cs.code = 'completed'
  ) AS "childDone"
`;

const TASK_JOINS = `
  JOIN cfg_options ty ON ty.id = t.task_type_id
  JOIN cfg_options st ON st.id = t.status_id
  JOIN cfg_options pr ON pr.id = t.priority_id
  LEFT JOIN core_users au ON au.id = t.assignee_id
  LEFT JOIN core_users bu ON bu.id = t.assigned_by
`;

export class TaskRepository {
  async list(
    sql: SqlExecutor,
    projectId: string,
    filter: TaskListFilter,
    page: PageQuery,
  ): Promise<{ items: TaskRow[]; total: number }> {
    const where = ['t.project_id = $1', 't.deleted_at IS NULL'];
    const params: unknown[] = [projectId];
    if (filter.parentId) {
      params.push(filter.parentId);
      where.push(`t.parent_id = $${params.length}`);
    } else {
      where.push('t.parent_id IS NULL');
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where.push(`t.name ILIKE $${params.length}`);
    }
    if (filter.priorityId) {
      params.push(filter.priorityId);
      where.push(`t.priority_id = $${params.length}`);
    }
    if (filter.assigneeId) {
      params.push(filter.assigneeId);
      where.push(`t.assignee_id = $${params.length}`);
    }
    if (filter.dueOn) {
      params.push(filter.dueOn);
      where.push(`t.due_on = $${params.length}`);
    }
    const clause = where.join(' AND ');
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM prj_tasks t WHERE ${clause}`,
      params,
    );
    const items = await sql.query<TaskRow>(
      `SELECT ${TASK_COLUMNS}
         FROM prj_tasks t
         ${TASK_JOINS}
        WHERE ${clause}
        ORDER BY t.position, t.created_at
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, projectId: string, taskId: string): Promise<TaskRow | null> {
    const rows = await sql.query<TaskRow>(
      `SELECT ${TASK_COLUMNS}
         FROM prj_tasks t
         ${TASK_JOINS}
        WHERE t.id = $1
          AND t.project_id = $2
          AND t.deleted_at IS NULL`,
      [taskId, projectId],
    );
    return rows[0] ?? null;
  }

  async parentId(sql: SqlExecutor, taskId: string): Promise<string | null> {
    // const rows = await sql.query<{ parentId: string | null }>(
    //   `SELECT parent_id AS "parentId" FROM prj_tasks WHERE id = $1 AND deleted_at IS NULL`,
    //   [taskId],
    // );
    const row = await orm().findOne(ProjectTaskRecord, {
      where: { id: taskId, deletedAt: IsNull() },
    });
    return row?.parentId ?? null;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      id: string;
      projectId: string;
      parentId: string | null;
      name: string;
      description: string | null;
      taskTypeId: string;
      statusId: string;
      priorityId: string;
      assigneeId: string | null;
      assignedBy: string | null;
      startOn: string | null;
      dueOn: string | null;
      estimateMinutes: number | null;
      blockedReason: string | null;
      customFields: Record<string, unknown>;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_tasks (
         id, project_id, parent_id, name, description, task_type_id, status_id, priority_id,
         assignee_id, assigned_by, start_on, due_on, estimate_minutes, blocked_reason, custom_fields, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16)`,
      [
        input.id,
        input.projectId,
        input.parentId,
        input.name,
        input.description,
        input.taskTypeId,
        input.statusId,
        input.priorityId,
        input.assigneeId,
        input.assignedBy,
        input.startOn,
        input.dueOn,
        input.estimateMinutes,
        input.blockedReason,
        JSON.stringify(input.customFields),
        input.createdBy,
      ],
    );
  }

  async update(
    sql: SqlExecutor,
    projectId: string,
    taskId: string,
    input: {
      name: string;
      description: string | null;
      parentId: string | null;
      taskTypeId: string;
      statusId: string;
      priorityId: string;
      assigneeId: string | null;
      assignedBy: string | null;
      startOn: string | null;
      dueOn: string | null;
      estimateMinutes: number | null;
      blockedReason: string | null;
      customFields: Record<string, unknown>;
      startedAt: Date | null;
      completedAt: Date | null;
    },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_tasks
          SET name = $3,
              description = $4,
              parent_id = $5,
              task_type_id = $6,
              status_id = $7,
              priority_id = $8,
              assignee_id = $9,
              assigned_by = $10,
              start_on = $11,
              due_on = $12,
              estimate_minutes = $13,
              blocked_reason = $14,
              custom_fields = $15::jsonb,
              started_at = $16,
              completed_at = $17,
              updated_at = now()
        WHERE id = $1
          AND project_id = $2
          AND deleted_at IS NULL
        RETURNING id`,
      [
        taskId,
        projectId,
        input.name,
        input.description,
        input.parentId,
        input.taskTypeId,
        input.statusId,
        input.priorityId,
        input.assigneeId,
        input.assignedBy,
        input.startOn,
        input.dueOn,
        input.estimateMinutes,
        input.blockedReason,
        JSON.stringify(input.customFields),
        input.startedAt,
        input.completedAt,
      ],
    );
    return rows.length > 0;
  }

  async softDelete(sql: SqlExecutor, projectId: string, taskId: string): Promise<void> {
    await sql.query(
      `UPDATE prj_tasks
          SET deleted_at = now(), updated_at = now()
        WHERE project_id = $1
          AND deleted_at IS NULL
          AND (id = $2 OR parent_id = $2)`,
      [projectId, taskId],
    );
  }

  async listChecks(sql: SqlExecutor, taskId: string): Promise<CheckRow[]> {
    // return sql.query<CheckRow>(
    //   `SELECT id, task_id AS "taskId", label, done, position
    //      FROM prj_task_checks
    //     WHERE task_id = $1
    //     ORDER BY position, created_at`,
    //   [taskId],
    // );
    const rows = await orm().find(ProjectTaskCheckRecord, {
      where: { taskId },
      order: { position: 'ASC', createdAt: 'ASC' },
    });
    return rows.map((row) => ({
      id: row.id,
      taskId: row.taskId,
      label: row.label,
      done: row.done,
      position: row.position,
    }));
  }

  async insertCheck(sql: SqlExecutor, id: string, taskId: string, label: string): Promise<void> {
    await sql.query(
      `INSERT INTO prj_task_checks (id, task_id, label, position)
       VALUES ($1, $2, $3, (SELECT COALESCE(max(position), 0) + 1 FROM prj_task_checks WHERE task_id = $2))`,
      [id, taskId, label],
    );
  }

  async updateCheck(
    sql: SqlExecutor,
    taskId: string,
    checkId: string,
    input: { label: string; done: boolean },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_task_checks
          SET label = $3, done = $4
        WHERE id = $1 AND task_id = $2
        RETURNING id`,
      [checkId, taskId, input.label, input.done],
    );
    return rows.length > 0;
  }

  async deleteCheck(sql: SqlExecutor, taskId: string, checkId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM prj_task_checks WHERE id = $1 AND task_id = $2 RETURNING id`,
      [checkId, taskId],
    );
    return rows.length > 0;
  }

  async findCreator(sql: SqlExecutor, userId: string): Promise<TaskCreatorRow | null> {
    // const rows = await sql.query<TaskCreatorRow>(
    //   `SELECT id, first_name AS "firstName", last_name AS "lastName", email
    //      FROM core_users WHERE id = $1`,
    //   [userId],
    // );
    const row = await orm().findOne(UserRecord, { where: { id: userId } });
    if (row === null) return null;
    return { id: row.id, firstName: row.firstName, lastName: row.lastName, email: row.email };
  }

  async sumTrackedMinutes(sql: SqlExecutor, taskId: string): Promise<number> {
    const rows = await sql.query<{ total: string }>(
      `SELECT COALESCE(sum(minutes), 0)::text AS total
         FROM peo_timesheet_entries
        WHERE task_id = $1`,
      [taskId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  async listComments(sql: SqlExecutor, taskId: string): Promise<TaskCommentRow[]> {
    return sql.query<TaskCommentRow>(
      `SELECT c.id,
              c.task_id AS "taskId",
              c.author_id AS "authorId",
              u.first_name AS "authorFirstName",
              u.last_name AS "authorLastName",
              u.email AS "authorEmail",
              c.body,
              c.created_at AS "createdAt"
         FROM prj_task_comments c
         JOIN core_users u ON u.id = c.author_id
        WHERE c.task_id = $1
        ORDER BY c.created_at ASC`,
      [taskId],
    );
  }

  async insertComment(
    sql: SqlExecutor,
    input: { id: string; taskId: string; authorId: string; body: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_task_comments (id, task_id, author_id, body) VALUES ($1, $2, $3, $4)`,
      [input.id, input.taskId, input.authorId, input.body],
    );
  }

  async listAttachments(sql: SqlExecutor, taskId: string): Promise<TaskAttachmentRow[]> {
    return sql.query<TaskAttachmentRow>(
      `SELECT a.id,
              a.task_id AS "taskId",
              a.file_id AS "fileId",
              f.file_name AS "fileName",
              f.mime_type AS "mimeType",
              f.size_bytes::text AS "sizeBytes",
              f.category,
              a.attached_by AS "attachedBy",
              a.created_at AS "createdAt"
         FROM prj_task_attachments a
         JOIN storage_files f ON f.id = a.file_id AND f.deleted_at IS NULL
        WHERE a.task_id = $1
        ORDER BY a.created_at DESC`,
      [taskId],
    );
  }

  async insertAttachment(
    sql: SqlExecutor,
    input: { id: string; taskId: string; fileId: string; attachedBy: string },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO prj_task_attachments (id, task_id, file_id, attached_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (task_id, file_id) DO NOTHING
       RETURNING id`,
      [input.id, input.taskId, input.fileId, input.attachedBy],
    );
    return rows.length > 0;
  }

  async listTaskActivity(sql: SqlExecutor, taskId: string, limit = 40): Promise<TaskActivityRow[]> {
    return sql.query<TaskActivityRow>(
      `SELECT kind, action, subject, at, detail FROM (
        SELECT 'task'::text AS kind, 'Created'::text AS action, t.name AS subject,
               t.created_at AS at, NULL::text AS detail
          FROM prj_tasks t WHERE t.id = $1 AND t.deleted_at IS NULL
        UNION ALL
        SELECT 'task', 'Updated', t.name, t.updated_at, NULL
          FROM prj_tasks t WHERE t.id = $1 AND t.deleted_at IS NULL AND t.updated_at > t.created_at
        UNION ALL
        SELECT 'task', 'Started', t.name, t.started_at, NULL
          FROM prj_tasks t WHERE t.id = $1 AND t.deleted_at IS NULL AND t.started_at IS NOT NULL
        UNION ALL
        SELECT 'task', 'Finished', t.name, t.completed_at, NULL
          FROM prj_tasks t WHERE t.id = $1 AND t.deleted_at IS NULL AND t.completed_at IS NOT NULL
        UNION ALL
        SELECT 'comment', 'Commented', trim(u.first_name || ' ' || u.last_name), c.created_at,
               left(c.body, 120)
          FROM prj_task_comments c
          JOIN core_users u ON u.id = c.author_id
         WHERE c.task_id = $1
        UNION ALL
        SELECT 'attachment', 'Attached', f.file_name, a.created_at, f.category
          FROM prj_task_attachments a
          JOIN storage_files f ON f.id = a.file_id
         WHERE a.task_id = $1 AND f.deleted_at IS NULL
      ) events
      WHERE at IS NOT NULL
      ORDER BY at DESC
      LIMIT $2`,
      [taskId, limit],
    );
  }
}
