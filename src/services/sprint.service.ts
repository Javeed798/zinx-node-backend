import { randomUUID } from 'node:crypto';

import type {
  BacklogListQuery,
  CreateSprintBody,
  ReorderBacklogBody,
  SprintListQuery,
  UpdateSprintBody,
} from '../dtos/sprint.schema.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { SprintRepository, type SprintRow } from '../repositories/sprint.repository.js';
import type { Actor } from '../types/actor.js';

export class SprintService {
  private readonly sprints = new SprintRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async list(actor: Actor, workspaceId: string, query: SprintListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const projectIds = access.seeAll
        ? undefined
        : await this.projects.visibleProjectIds(tx, workspaceId, actor.userId);
      const found = await this.sprints.list(tx, workspaceId, {
        projectId: query.projectId,
        status: query.status,
        projectIds: access.seeAll ? undefined : projectIds,
      }, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const projectIds = access.seeAll
        ? undefined
        : await this.projects.visibleProjectIds(tx, workspaceId, actor.userId);
      const first = { page: 1, pageSize: 20 as const, offset: 0 };
      const active = await this.sprints.list(tx, workspaceId, { status: 'active', projectIds }, first);
      const planned = await this.sprints.list(tx, workspaceId, { status: 'planned', projectIds }, first);
      return {
        activeCount: active.total,
        plannedCount: planned.total,
        active: active.items,
        planned: planned.items,
      };
    });
  }

  async backlog(actor: Actor, workspaceId: string, query: BacklogListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const projectIds = access.seeAll
        ? undefined
        : await this.projects.visibleProjectIds(tx, workspaceId, actor.userId);
      const found = await this.sprints.listWorkspaceBacklog(
        tx,
        workspaceId,
        { projectId: query.projectId, projectIds: access.seeAll ? undefined : projectIds },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async reorderBacklog(actor: Actor, workspaceId: string, input: ReorderBacklogBody) {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access, actor, workspaceId, input.projectId);
      await this.sprints.reorderBacklog(tx, input.projectId, input.taskIds);
    });
  }

  async get(actor: Actor, workspaceId: string, sprintId: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const row = await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      const tasks = await this.sprints.listSprintTasks(tx, sprintId);
      const backlog = await this.sprints.listBacklog(tx, row.projectId);
      return { sprint: row, tasks, backlog };
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateSprintBody): Promise<SprintRow> {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access, actor, workspaceId, input.projectId);
      const id_ = id;
      await this.sprints.insert(tx, {
        id: id_,
        workspaceId,
        projectId: input.projectId,
        name: input.name,
        goal: input.goal ?? null,
        startOn: input.startOn ?? null,
        endOn: input.endOn ?? null,
        createdBy: actor.userId,
      });
    });
    return this.requireRow(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, sprintId: string, input: UpdateSprintBody): Promise<SprintRow> {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const row = await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (row.status === 'completed') {
        throw new ConflictError('SPRINT_CLOSED', 'Completed sprints cannot be edited');
      }
      await this.sprints.update(tx, sprintId, {
        name: input.name,
        goal: input.goal,
        startOn: input.startOn,
        endOn: input.endOn,
      });
    });
    return this.requireRow(actor, workspaceId, sprintId);
  }

  async start(actor: Actor, workspaceId: string, sprintId: string): Promise<SprintRow> {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const row = await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (row.status !== 'planned') {
        throw new ConflictError('SPRINT_NOT_PLANNED', 'Only planned sprints can be started');
      }
      if (await this.sprints.hasActive(tx, row.projectId)) {
        throw new ConflictError('SPRINT_ACTIVE_EXISTS', 'This project already has an active sprint');
      }
      await this.sprints.setStatus(tx, sprintId, 'active', { startedAt: new Date() });
    });
    return this.requireRow(actor, workspaceId, sprintId);
  }

  async complete(actor: Actor, workspaceId: string, sprintId: string): Promise<SprintRow> {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const row = await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (row.status !== 'active') {
        throw new ConflictError('SPRINT_NOT_ACTIVE', 'Only the active sprint can be completed');
      }
      await this.sprints.carryOpenTasks(tx, sprintId);
      await this.sprints.setStatus(tx, sprintId, 'completed', { completedAt: new Date() });
    });
    return this.requireRow(actor, workspaceId, sprintId);
  }

  async addTasks(actor: Actor, workspaceId: string, sprintId: string, taskIds: string[]) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const row = await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (row.status === 'completed') {
        throw new ConflictError('SPRINT_CLOSED', 'Cannot add tasks to a completed sprint');
      }
      const added = await this.sprints.assignTasks(tx, sprintId, row.projectId, taskIds);
      return { added };
    });
  }

  async removeTask(actor: Actor, workspaceId: string, sprintId: string, taskId: string) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (!(await this.sprints.unassignTask(tx, sprintId, taskId))) {
        throw new NotFoundError('Task', taskId);
      }
    });
  }

  async updateTaskPoints(
    actor: Actor,
    workspaceId: string,
    sprintId: string,
    taskId: string,
    storyPoints: number | null,
  ) {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.requireSprint(tx, access, actor, workspaceId, sprintId);
      if (!(await this.sprints.updateTaskPoints(tx, sprintId, taskId, storyPoints))) {
        throw new NotFoundError('Task', taskId);
      }
    });
  }

  private async requireRow(actor: Actor, workspaceId: string, sprintId: string): Promise<SprintRow> {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      return this.requireSprint(tx, access, actor, workspaceId, sprintId);
    });
  }

  private async requireSprint(
    tx: SqlExecutor,
    access: { seeAll: boolean },
    actor: Actor,
    workspaceId: string,
    sprintId: string,
  ): Promise<SprintRow> {
    const row = await this.sprints.find(tx, workspaceId, sprintId);
    if (row === null) throw new NotFoundError('Sprint', sprintId);
    await this.visibleProject(tx, access, actor, workspaceId, row.projectId);
    return row;
  }

  private async access(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<{ seeAll: boolean }> {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    if (row.memberRole === null && !privileged) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    return { seeAll: privileged };
  }

  private async visibleProject(
    tx: SqlExecutor,
    access: { seeAll: boolean },
    actor: Actor,
    workspaceId: string,
    projectId: string,
  ): Promise<void> {
    const project = await this.projects.findInWorkspace(tx, workspaceId, projectId);
    if (project === null) throw new NotFoundError('Project', projectId);
    if (!access.seeAll && !(await this.projects.canOpenProject(tx, projectId, actor.userId))) {
      throw new NotFoundError('Project', projectId);
    }
  }
}
