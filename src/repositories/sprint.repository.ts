import type { PageQuery } from '../http/page.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type SprintRow = {
  id: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  projectCode: string;
  name: string;
  goal: string | null;
  status: 'planned' | 'active' | 'completed';
  startOn: string | null;
  endOn: string | null;
  position: number;
  taskCount: number;
  committedPoints: number;
  completedPoints: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SprintTaskRow = {
  id: string;
  name: string;
  statusName: string;
  statusCode: string;
  statusColor: string | null;
  priorityName: string;
  assigneeFirstName: string | null;
  assigneeLastName: string | null;
  storyPoints: number | null;
  completed: boolean;
};

export type BacklogTaskRow = SprintTaskRow & {
  projectId: string;
  projectName: string;
  projectCode: string;
  position: number;
  dueOn: string | null;
};

const SPRINT_SELECT = `
  s.id,
  s.workspace_id AS "workspaceId",
  s.project_id AS "projectId",
  p.name AS "projectName",
  p.code AS "projectCode",
  s.name,
  s.goal,
  s.status,
  s.start_on::text AS "startOn",
  s.end_on::text AS "endOn",
  s.position,
  s.started_at AS "startedAt",
  s.completed_at AS "completedAt",
  s.created_at AS "createdAt",
  s.updated_at AS "updatedAt",
  (
    SELECT count(*)::int FROM prj_tasks t
     WHERE t.sprint_id = s.id AND t.deleted_at IS NULL AND t.parent_id IS NULL
  ) AS "taskCount",
  COALESCE((
    SELECT sum(t.story_points)::int FROM prj_tasks t
     WHERE t.sprint_id = s.id AND t.deleted_at IS NULL AND t.parent_id IS NULL
  ), 0) AS "committedPoints",
  COALESCE((
    SELECT sum(t.story_points)::int
      FROM prj_tasks t
      JOIN cfg_options st ON st.id = t.status_id
     WHERE t.sprint_id = s.id AND t.deleted_at IS NULL AND t.parent_id IS NULL
       AND st.code = 'completed'
  ), 0) AS "completedPoints"
`;

export class SprintRepository {
  async list(
    tx: SqlExecutor,
    workspaceId: string,
    filter: { projectId?: string; status?: string; projectIds?: string[] | null },
    page: PageQuery,
  ): Promise<{ items: SprintRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `s.workspace_id = $1 AND s.deleted_at IS NULL`;
    if (filter.projectId) {
      params.push(filter.projectId);
      where += ` AND s.project_id = $${params.length}`;
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND s.status = $${params.length}`;
    }
    if (filter.projectIds !== undefined && filter.projectIds !== null) {
      if (filter.projectIds.length === 0) {
        return { items: [], total: 0 };
      }
      params.push(filter.projectIds);
      where += ` AND s.project_id = ANY($${params.length}::uuid[])`;
    }

    const totalRows = await tx.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM prj_sprints s WHERE ${where}`,
      params,
    );
    const total = Number(totalRows[0]?.count ?? 0);

    params.push(page.pageSize, page.offset);
    const items = await tx.query<SprintRow>(
      `SELECT ${SPRINT_SELECT}
         FROM prj_sprints s
         JOIN prj_projects p ON p.id = s.project_id AND p.deleted_at IS NULL
        WHERE ${where}
        ORDER BY
          CASE s.status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
          s.start_on DESC NULLS LAST,
          s.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { items, total };
  }

  async find(tx: SqlExecutor, workspaceId: string, sprintId: string): Promise<SprintRow | null> {
    const rows = await tx.query<SprintRow>(
      `SELECT ${SPRINT_SELECT}
         FROM prj_sprints s
         JOIN prj_projects p ON p.id = s.project_id AND p.deleted_at IS NULL
        WHERE s.id = $1 AND s.workspace_id = $2 AND s.deleted_at IS NULL`,
      [sprintId, workspaceId],
    );
    return rows[0] ?? null;
  }

  async insert(
    tx: SqlExecutor,
    input: {
      id: string;
      workspaceId: string;
      projectId: string;
      name: string;
      goal: string | null;
      startOn: string | null;
      endOn: string | null;
      createdBy: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO prj_sprints (id, workspace_id, project_id, name, goal, start_on, end_on, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.id,
        input.workspaceId,
        input.projectId,
        input.name,
        input.goal,
        input.startOn,
        input.endOn,
        input.createdBy,
      ],
    );
  }

  async update(
    tx: SqlExecutor,
    sprintId: string,
    patch: { name?: string; goal?: string | null; startOn?: string | null; endOn?: string | null },
  ): Promise<void> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [sprintId];
    if (patch.name !== undefined) {
      params.push(patch.name);
      sets.push(`name = $${params.length}`);
    }
    if (patch.goal !== undefined) {
      params.push(patch.goal);
      sets.push(`goal = $${params.length}`);
    }
    if (patch.startOn !== undefined) {
      params.push(patch.startOn);
      sets.push(`start_on = $${params.length}`);
    }
    if (patch.endOn !== undefined) {
      params.push(patch.endOn);
      sets.push(`end_on = $${params.length}`);
    }
    await tx.query(`UPDATE prj_sprints SET ${sets.join(', ')} WHERE id = $1 AND deleted_at IS NULL`, params);
  }

  async setStatus(tx: SqlExecutor, sprintId: string, status: string, extra?: { startedAt?: Date; completedAt?: Date }) {
    const params: unknown[] = [sprintId, status];
    let sql = `UPDATE prj_sprints SET status = $2, updated_at = now()`;
    if (extra?.startedAt) {
      params.push(extra.startedAt);
      sql += `, started_at = $${params.length}`;
    }
    if (extra?.completedAt) {
      params.push(extra.completedAt);
      sql += `, completed_at = $${params.length}`;
    }
    sql += ` WHERE id = $1 AND deleted_at IS NULL`;
    await tx.query(sql, params);
  }

  async hasActive(tx: SqlExecutor, projectId: string, exceptSprintId?: string): Promise<boolean> {
    const params: unknown[] = [projectId];
    let sql = `SELECT 1 FROM prj_sprints WHERE project_id = $1 AND status = 'active' AND deleted_at IS NULL`;
    if (exceptSprintId) {
      params.push(exceptSprintId);
      sql += ` AND id <> $${params.length}`;
    }
    sql += ` LIMIT 1`;
    const rows = await tx.query(sql, params);
    return rows.length > 0;
  }

  async listSprintTasks(tx: SqlExecutor, sprintId: string): Promise<SprintTaskRow[]> {
    return tx.query<SprintTaskRow>(
      `SELECT t.id, t.name,
              st.name AS "statusName", st.code AS "statusCode", st.color AS "statusColor",
              pr.name AS "priorityName",
              au.first_name AS "assigneeFirstName", au.last_name AS "assigneeLastName",
              t.story_points AS "storyPoints",
              (st.code = 'completed') AS completed
         FROM prj_tasks t
         JOIN cfg_options st ON st.id = t.status_id
         JOIN cfg_options pr ON pr.id = t.priority_id
         LEFT JOIN core_users au ON au.id = t.assignee_id
        WHERE t.sprint_id = $1 AND t.deleted_at IS NULL AND t.parent_id IS NULL
        ORDER BY t.position, t.created_at`,
      [sprintId],
    );
  }

  async listBacklog(tx: SqlExecutor, projectId: string, limit = 100): Promise<SprintTaskRow[]> {
    return tx.query<SprintTaskRow>(
      `SELECT t.id, t.name,
              st.name AS "statusName", st.code AS "statusCode", st.color AS "statusColor",
              pr.name AS "priorityName",
              au.first_name AS "assigneeFirstName", au.last_name AS "assigneeLastName",
              t.story_points AS "storyPoints",
              (st.code = 'completed') AS completed
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id
         JOIN cfg_options st ON st.id = t.status_id
         JOIN cfg_options pr ON pr.id = t.priority_id
         LEFT JOIN core_users au ON au.id = t.assignee_id
        WHERE t.project_id = $1 AND t.sprint_id IS NULL AND t.deleted_at IS NULL AND t.parent_id IS NULL
        ORDER BY t.position, t.created_at
        LIMIT $2`,
      [projectId, limit],
    );
  }

  async listWorkspaceBacklog(
    tx: SqlExecutor,
    workspaceId: string,
    filter: { projectId?: string; projectIds?: string[] | null },
    page: PageQuery,
  ): Promise<{ items: BacklogTaskRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `
      p.workspace_id = $1
      AND t.sprint_id IS NULL
      AND t.deleted_at IS NULL
      AND t.parent_id IS NULL
      AND st.code <> 'completed'
    `;
    if (filter.projectId) {
      params.push(filter.projectId);
      where += ` AND t.project_id = $${params.length}`;
    }
    if (filter.projectIds !== undefined && filter.projectIds !== null) {
      if (filter.projectIds.length === 0) {
        return { items: [], total: 0 };
      }
      params.push(filter.projectIds);
      where += ` AND t.project_id = ANY($${params.length}::uuid[])`;
    }

    const totalRows = await tx.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id
         JOIN cfg_options st ON st.id = t.status_id
        WHERE ${where}`,
      params,
    );
    const total = Number(totalRows[0]?.count ?? 0);

    params.push(page.pageSize, page.offset);
    const items = await tx.query<BacklogTaskRow>(
      `SELECT t.id, t.name,
              t.project_id AS "projectId",
              p.name AS "projectName",
              p.code AS "projectCode",
              t.position,
              t.due_on::text AS "dueOn",
              st.name AS "statusName", st.code AS "statusCode", st.color AS "statusColor",
              pr.name AS "priorityName",
              au.first_name AS "assigneeFirstName", au.last_name AS "assigneeLastName",
              t.story_points AS "storyPoints",
              false AS completed
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id
         JOIN cfg_options st ON st.id = t.status_id
         JOIN cfg_options pr ON pr.id = t.priority_id
         LEFT JOIN core_users au ON au.id = t.assignee_id
        WHERE ${where}
        ORDER BY p.name, t.position, t.created_at
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { items, total };
  }

  async reorderBacklog(tx: SqlExecutor, projectId: string, taskIds: string[]): Promise<void> {
    for (let index = 0; index < taskIds.length; index += 1) {
      await tx.query(
        `UPDATE prj_tasks SET position = $1, updated_at = now()
          WHERE id = $2 AND project_id = $3 AND sprint_id IS NULL AND deleted_at IS NULL`,
        [index + 1, taskIds[index], projectId],
      );
    }
  }

  async assignTasks(tx: SqlExecutor, sprintId: string, projectId: string, taskIds: string[]): Promise<number> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE prj_tasks SET sprint_id = $1, updated_at = now()
        WHERE id = ANY($2::uuid[]) AND project_id = $3 AND deleted_at IS NULL AND parent_id IS NULL
        RETURNING id`,
      [sprintId, taskIds, projectId],
    );
    return rows.length;
  }

  async unassignTask(tx: SqlExecutor, sprintId: string, taskId: string): Promise<boolean> {
    const rows = await tx.query(
      `UPDATE prj_tasks SET sprint_id = NULL, updated_at = now()
        WHERE id = $1 AND sprint_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [taskId, sprintId],
    );
    return rows.length > 0;
  }

  async updateTaskPoints(tx: SqlExecutor, sprintId: string, taskId: string, storyPoints: number | null): Promise<boolean> {
    const rows = await tx.query(
      `UPDATE prj_tasks SET story_points = $3, updated_at = now()
        WHERE id = $1 AND sprint_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [taskId, sprintId, storyPoints],
    );
    return rows.length > 0;
  }

  async carryOpenTasks(tx: SqlExecutor, fromSprintId: string): Promise<number> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE prj_tasks t SET sprint_id = NULL, updated_at = now()
        FROM cfg_options st
       WHERE t.sprint_id = $1 AND t.status_id = st.id AND st.code <> 'completed' AND t.deleted_at IS NULL
       RETURNING t.id`,
      [fromSprintId],
    );
    return rows.length;
  }
}
