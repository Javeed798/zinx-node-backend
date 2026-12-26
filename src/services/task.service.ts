import { randomUUID } from 'node:crypto';

import type { CreateTaskBody, UpdateTaskBody } from '../dtos/task.schema.js';
import { pageOf, type Page, type PageQuery } from '../http/page.js';
import type { TaskListFilter } from '../repositories/task.repository.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { StorageFileRepository } from '../repositories/storage-file.repository.js';
import { TaskRepository, type CheckRow, type TaskRow } from '../repositories/task.repository.js';
import type { Actor } from '../types/actor.js';
import type { OptionService } from './option.service.js';
import type { WorkspaceCustomFieldValidator } from './workspace-custom-field-validator.js';
import type { WorkspaceNotificationDispatch } from './workspace-notification-dispatch.js';
import type { WorkspaceSettingsReader } from './workspace-settings-reader.js';
import { assertTaskStatusTransition } from './workspace-workflow-guard.js';

export class TaskService {
  private readonly tasks = new TaskRepository();
  private readonly projects = new ProjectRepository();
  private readonly storageFiles = new StorageFileRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly options: OptionService,
    private readonly settingsReader: WorkspaceSettingsReader,
    private readonly customFields: WorkspaceCustomFieldValidator,
    private readonly notifications: WorkspaceNotificationDispatch,
  ) {}

  async list(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    filter: TaskListFilter,
    page: PageQuery,
  ): Promise<Page<TaskRow>> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      const found = await this.tasks.list(tx, projectId, filter, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.sql.read(async (tx) => {
      const project = await this.visible(tx, actor, workspaceId, projectId);
      const task = await this.tasks.find(tx, projectId, taskId);
      if (task === null) {
        throw new NotFoundError('Task', taskId);
      }
      const [checks, comments, attachments, activity, creator, trackedMinutes, subtasks] =
        await Promise.all([
          this.tasks.listChecks(tx, taskId),
          this.tasks.listComments(tx, taskId),
          this.tasks.listAttachments(tx, taskId),
          this.tasks.listTaskActivity(tx, taskId),
          this.tasks.findCreator(tx, task.createdBy),
          this.tasks.sumTrackedMinutes(tx, taskId),
          this.tasks.list(tx, projectId, { parentId: taskId }, { page: 1, pageSize: 50, offset: 0 }),
        ]);
      return {
        task,
        checks,
        project: { id: project.id, name: project.name, code: project.code },
        creator,
        comments: comments.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        attachments: attachments.map((row) => ({
          ...row,
          sizeBytes: Number(row.sizeBytes),
          createdAt: row.createdAt.toISOString(),
        })),
        activity: activity.map((row) => ({
          ...row,
          at: row.at.toISOString(),
        })),
        trackedMinutes,
        subtasks: subtasks.items,
      };
    });
  }

  async addComment(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    body: string,
  ) {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      const task = await this.requireTask(tx, projectId, taskId);
      const id = randomUUID();
      await this.tasks.insertComment(tx, { id, taskId, authorId: actor.userId, body });
      if (task.assigneeId !== null && task.assigneeId !== actor.userId) {
        await this.notifications.emit(tx, {
          workspaceId,
          event: 'task_commented',
          userId: task.assigneeId,
          title: `New comment on ${task.name}`,
          body,
          actorId: actor.userId,
          actionUrl: await this.taskUrl(tx, workspaceId, projectId, taskId),
          metadata: { taskId, projectId },
        });
      }
      return {
        id,
        comments: (await this.tasks.listComments(tx, taskId)).map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
      };
    });
  }

  async attachFile(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    fileId: string,
  ) {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.requireTask(tx, projectId, taskId);
      const file = await this.storageFiles.find(tx, workspaceId, fileId);
      if (file === null) {
        throw new NotFoundError('File', fileId);
      }
      const id = randomUUID();
      const linked = await this.tasks.insertAttachment(tx, {
        id,
        taskId,
        fileId,
        attachedBy: actor.userId,
      });
      if (!linked) {
        throw new ConflictError('ATTACHMENT_EXISTS', 'That file is already on this task');
      }
      return {
        attachments: (await this.tasks.listAttachments(tx, taskId)).map((row) => ({
          ...row,
          sizeBytes: Number(row.sizeBytes),
          createdAt: row.createdAt.toISOString(),
        })),
      };
    });
  }

  async create(actor: Actor, workspaceId: string, projectId: string, input: CreateTaskBody): Promise<TaskRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.options.requireOption(tx, actor, input.taskTypeId, 'task_type');
      await this.options.requireOption(tx, actor, input.statusId, 'status');
      await this.options.requireOption(tx, actor, input.priorityId, 'priority');
      const parentId = await this.parentOrNull(tx, projectId, input.parentId ?? null);
      const assigneeId = await this.memberOrNull(tx, projectId, input.assigneeId ?? null, actor.userId);
      const customFields = await this.customFields.validate(
        workspaceId,
        'task',
        input.customFields,
      );
      const id = randomUUID();
      await this.tasks.insert(tx, {
        id,
        projectId,
        parentId,
        name: input.name,
        description: blank(input.description),
        taskTypeId: input.taskTypeId,
        statusId: input.statusId,
        priorityId: input.priorityId,
        assigneeId,
        assignedBy: assigneeId === null ? null : actor.userId,
        startOn: input.startOn ?? null,
        dueOn: input.dueOn ?? null,
        estimateMinutes: input.estimateMinutes ?? null,
        blockedReason: blank(input.blockedReason ?? undefined),
        customFields,
        createdBy: actor.userId,
      });
      const created = await this.tasks.find(tx, projectId, id);
      if (created === null) {
        throw new NotFoundError('Task', id);
      }
      if (assigneeId !== null) {
        await tx.query(
          `INSERT INTO prj_task_assignees (task_id, user_id, assigned_by)
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [id, assigneeId, actor.userId],
        );
      }
      if (assigneeId !== null) {
        await this.notifications.emit(tx, {
          workspaceId,
          event: 'task_assigned',
          userId: assigneeId,
          title: `Task assigned: ${created.name}`,
          body: created.description ?? undefined,
          actorId: actor.userId,
          actionUrl: await this.taskUrl(tx, workspaceId, projectId, created.id),
          metadata: { taskId: created.id, projectId },
        });
      }
      return created;
    });
  }

  async update(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    input: UpdateTaskBody,
  ): Promise<TaskRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      const current = await this.requireTask(tx, projectId, taskId);
      if (input.taskTypeId) {
        await this.options.requireOption(tx, actor, input.taskTypeId, 'task_type');
      }
      if (input.statusId) {
        await this.options.requireOption(tx, actor, input.statusId, 'status');
      }
      if (input.priorityId) {
        await this.options.requireOption(tx, actor, input.priorityId, 'priority');
      }
      const parentId =
        input.parentId !== undefined
          ? await this.parentOrNull(tx, projectId, input.parentId, taskId)
          : current.parentId;
      const assigneeId =
        input.assigneeId !== undefined
          ? await this.memberOrNull(tx, projectId, input.assigneeId, actor.userId)
          : current.assigneeId;
      const assignedBy =
        assigneeId === null ? null : assigneeId === current.assigneeId ? current.assignedBy : actor.userId;
      const nextStatusId = input.statusId ?? current.statusId;
      const profile = await this.settingsReader.profileForWorkspace(workspaceId);
      if (nextStatusId !== current.statusId) {
        const toCode = await this.optionCode(tx, nextStatusId);
        assertTaskStatusTransition({
          profile,
          fromStatusCode: current.statusCode,
          toStatusCode: toCode,
          assigneeId,
          transitionNote: input.transitionNote ?? null,
        });
      }
      const customFields =
        input.customFields !== undefined
          ? await this.customFields.validate(workspaceId, 'task', input.customFields)
          : current.customFields;
      const saved = await this.tasks.update(tx, projectId, taskId, {
        name: input.name ?? current.name,
        description: input.description !== undefined ? blank(input.description) : current.description,
        parentId,
        taskTypeId: input.taskTypeId ?? current.taskTypeId,
        statusId: nextStatusId,
        priorityId: input.priorityId ?? current.priorityId,
        assigneeId,
        assignedBy,
        startOn: input.startOn !== undefined ? input.startOn : current.startOn,
        dueOn: input.dueOn !== undefined ? input.dueOn : current.dueOn,
        estimateMinutes:
          input.estimateMinutes !== undefined ? input.estimateMinutes : current.estimateMinutes,
        blockedReason:
          input.blockedReason !== undefined ? blank(input.blockedReason ?? undefined) : current.blockedReason,
        customFields,
        startedAt: current.startedAt,
        completedAt: current.completedAt,
      });
      if (!saved) {
        throw new NotFoundError('Task', taskId);
      }
      const updated = await this.requireTask(tx, projectId, taskId);
      if (assigneeId !== current.assigneeId) {
        if (current.assigneeId !== null) {
          await tx.query(`DELETE FROM prj_task_assignees WHERE task_id = $1 AND user_id = $2`, [
            taskId,
            current.assigneeId,
          ]);
        }
        if (assigneeId !== null) {
          await tx.query(
            `INSERT INTO prj_task_assignees (task_id, user_id, assigned_by)
             VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING`,
            [taskId, assigneeId, actor.userId],
          );
        }
      }
      if (assigneeId !== null && assigneeId !== current.assigneeId) {
        await this.notifications.emit(tx, {
          workspaceId,
          event: 'task_assigned',
          userId: assigneeId,
          title: `Task assigned: ${updated.name}`,
          body: updated.description ?? undefined,
          actorId: actor.userId,
          actionUrl: await this.taskUrl(tx, workspaceId, projectId, updated.id),
          metadata: { taskId: updated.id, projectId },
        });
      }
      return updated;
    });
  }

  async remove(actor: Actor, workspaceId: string, projectId: string, taskId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.requireTask(tx, projectId, taskId);
      await this.tasks.softDelete(tx, projectId, taskId);
    });
  }

  async mark(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    action: 'start' | 'complete' | 'reopen',
  ): Promise<TaskRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      const current = await this.requireTask(tx, projectId, taskId);
      const statusId =
        action === 'complete'
          ? await this.options.defaultId(tx, 'status', 'completed')
          : action === 'reopen'
            ? await this.options.defaultId(tx, 'status', 'active')
            : current.statusCode === 'planned'
              ? await this.options.defaultId(tx, 'status', 'active')
              : current.statusId;
      const startedAt = action === 'start' ? (current.startedAt ?? new Date()) : action === 'reopen' ? current.startedAt : current.startedAt;
      const completedAt = action === 'complete' ? new Date() : action === 'reopen' ? null : current.completedAt;
      const profile = await this.settingsReader.profileForWorkspace(workspaceId);
      const toCode = await this.optionCode(tx, statusId);
      assertTaskStatusTransition({
        profile,
        fromStatusCode: current.statusCode,
        toStatusCode: toCode,
        assigneeId: current.assigneeId,
        transitionNote: null,
      });
      await this.tasks.update(tx, projectId, taskId, {
        name: current.name,
        description: current.description,
        parentId: current.parentId,
        taskTypeId: current.taskTypeId,
        statusId,
        priorityId: current.priorityId,
        assigneeId: current.assigneeId,
        assignedBy: current.assignedBy,
        startOn: current.startOn,
        dueOn: current.dueOn,
        estimateMinutes: current.estimateMinutes,
        blockedReason: current.blockedReason,
        customFields: current.customFields,
        startedAt,
        completedAt,
      });
      return this.requireTask(tx, projectId, taskId);
    });
  }

  async addCheck(actor: Actor, workspaceId: string, projectId: string, taskId: string, label: string) {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.requireTask(tx, projectId, taskId);
      const id = randomUUID();
      await this.tasks.insertCheck(tx, id, taskId, label);
      const checks = await this.tasks.listChecks(tx, taskId);
      const created = checks.find((item) => item.id === id);
      if (created === undefined) {
        throw new NotFoundError('Check', id);
      }
      return created;
    });
  }

  async editCheck(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    checkId: string,
    input: { label?: string; done?: boolean },
  ): Promise<CheckRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.requireTask(tx, projectId, taskId);
      const checks = await this.tasks.listChecks(tx, taskId);
      const current = checks.find((item) => item.id === checkId);
      if (current === undefined) {
        throw new NotFoundError('Check', checkId);
      }
      const saved = await this.tasks.updateCheck(tx, taskId, checkId, {
        label: input.label ?? current.label,
        done: input.done ?? current.done,
      });
      if (!saved) {
        throw new NotFoundError('Check', checkId);
      }
      const next = (await this.tasks.listChecks(tx, taskId)).find((item) => item.id === checkId);
      if (next === undefined) {
        throw new NotFoundError('Check', checkId);
      }
      return next;
    });
  }

  async removeCheck(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    checkId: string,
  ): Promise<void> {
    const removed = await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId, projectId);
      await this.requireTask(tx, projectId, taskId);
      return this.tasks.deleteCheck(tx, taskId, checkId);
    });
    if (!removed) {
      throw new NotFoundError('Check', checkId);
    }
  }

  private async visible(tx: SqlExecutor, actor: Actor, workspaceId: string, projectId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    if (row.memberRole === null && !privileged) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    const project = await this.projects.findInWorkspace(tx, workspaceId, projectId);
    if (project === null) {
      throw new NotFoundError('Project', projectId);
    }
    if (!privileged && !(await this.projects.canOpenProject(tx, projectId, actor.userId))) {
      throw new NotFoundError('Project', projectId);
    }
    return project;
  }

  private async taskUrl(tx: SqlExecutor, workspaceId: string, projectId: string, taskId: string): Promise<string | null> {
    const rows = await tx.query<{ organizationId: string }>(
      `SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`,
      [workspaceId],
    );
    const org = rows[0]?.organizationId;
    return org ? `/org/${org}/w/${workspaceId}/work/projects/${projectId}/tasks/${taskId}` : null;
  }

  private async requireTask(tx: SqlExecutor, projectId: string, taskId: string): Promise<TaskRow> {
    const task = await this.tasks.find(tx, projectId, taskId);
    if (task === null) {
      throw new NotFoundError('Task', taskId);
    }
    return task;
  }

  private async optionCode(tx: SqlExecutor, optionId: string): Promise<string> {
    const rows = await tx.query<{ code: string }>(
      `SELECT code FROM cfg_options WHERE id = $1 AND deleted_at IS NULL`,
      [optionId],
    );
    return rows[0]?.code ?? '';
  }

  private async parentOrNull(
    tx: SqlExecutor,
    projectId: string,
    parentId: string | null,
    selfId?: string,
  ): Promise<string | null> {
    if (parentId === null) {
      return null;
    }
    if (parentId === selfId) {
      throw new ConflictError('TASK_PARENT', 'A task cannot contain itself');
    }
    const parent = await this.tasks.find(tx, projectId, parentId);
    if (parent === null) {
      throw new ConflictError('TASK_PARENT', 'Parent task was not found');
    }
    let cursor: string | null = parent.id;
    let depth = 0;
    while (cursor !== null) {
      if (cursor === selfId) {
        throw new ConflictError('TASK_PARENT', 'A task cannot contain itself');
      }
      depth += 1;
      if (depth > 8) {
        throw new ConflictError('TASK_PARENT', 'Subtasks can nest at most eight levels');
      }
      const row = await this.tasks.find(tx, projectId, cursor);
      cursor = row?.parentId ?? null;
    }
    return parent.id;
  }

  private async memberOrNull(
    tx: SqlExecutor,
    projectId: string,
    userId: string | null,
    actorUserId: string,
  ): Promise<string | null> {
    if (userId === null) {
      return null;
    }
    // Workspace admins can open a project without being on its roster.
    // Self-assign must still work for the person who already passed visible().
    if (userId === actorUserId) {
      return userId;
    }
    if (!(await this.projects.canOpenProject(tx, projectId, userId))) {
      throw new AuthorizationError('FORBIDDEN', 'Assign tasks only to people on this project or its teams');
    }
    return userId;
  }
}

function blank(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length === 0 ? null : trimmed;
}
