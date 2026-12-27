import { randomBytes, randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import { PeoEmployeeRecord } from '../persistence/peo-employee.record.js';
import { PeoLeaveRequestRecord } from '../persistence/peo-leave-request.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskCheckRecord } from '../persistence/project-task-check.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { PrjSprintRecord } from '../persistence/prj-sprint.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { WhiteboardRecord } from '../persistence/whiteboard.record.js';
import { PrjGitHookRecord } from '../persistence/work-planning.records.js';
import {
  PrjIntakeFormRecord,
  PrjIntakeSubmissionRecord,
  PrjLabelRecord,
  PrjReleaseRecord,
  PrjReleaseTaskRecord,
  PrjSavedViewRecord,
  PrjSprintSnapshotRecord,
  PrjTaskAssigneeRecord,
  PrjTaskCommentRecord,
  PrjTaskGitLinkRecord,
  PrjTaskLabelRecord,
  PrjTaskLinkRecord,
  PrjTaskRecurrenceRecord,
  PrjTaskTemplateRecord,
  PrjTaskWatcherRecord,
} from '../persistence/work-capability.records.js';
import { PrjBaselineRecord, PrjBaselineTaskRecord } from '../persistence/work-pmo-control.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import type { WorkPmoService } from './work-pmo.service.js';
import { pageItems, type WorkListQuery } from './work-page.js';
import { criticalPath, slipDays } from './work-schedule.js';
import type { WorkspaceNotificationDispatch } from './workspace-notification-dispatch.js';

type Person = { id: string; firstName: string; lastName: string; email: string };

export class WorkCapabilityService {
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly notifications: WorkspaceNotificationDispatch,
    private readonly pmo: WorkPmoService,
  ) {}

  listLabels(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjLabelRecord, {
        where: { workspaceId, deletedAt: IsNull() },
        order: { name: 'ASC' },
      });
      return { items };
    });
  }

  createLabel(actor: Actor, workspaceId: string, input: { name: string; color?: string }) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const existing = await tx.em
        .createQueryBuilder(PrjLabelRecord, 'l')
        .where('l.workspaceId = :workspaceId AND lower(l.name) = lower(:name) AND l.deletedAt IS NULL', {
          workspaceId,
          name: input.name,
        })
        .getOne();
      if (existing) throw new ConflictError('LABEL_EXISTS', 'That label already exists');
      const row = tx.em.create(PrjLabelRecord, {
        id: randomUUID(),
        workspaceId,
        name: input.name,
        color: input.color ?? '#64748b',
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  deleteLabel(actor: Actor, workspaceId: string, labelId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjLabelRecord, { where: { id: labelId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Label', labelId);
      row.deletedAt = new Date();
      await tx.em.save(row);
    });
  }

  getTaskExtras(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.orm.read(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      return this.loadExtras(tx, actor, projectId, taskId);
    });
  }

  setAssignees(actor: Actor, workspaceId: string, projectId: string, taskId: string, userIds: string[]) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const unique = [...new Set(userIds)];
      for (const userId of unique) await this.requireAssignable(tx, projectId, userId, actor.userId);
      await tx.em.delete(PrjTaskAssigneeRecord, { taskId });
      if (unique.length) {
        await tx.em.save(
          unique.map((userId) =>
            tx.em.create(PrjTaskAssigneeRecord, {
              taskId,
              userId,
              assignedBy: actor.userId,
              createdAt: new Date(),
            }),
          ),
        );
      }
      task.assigneeId = unique[0] ?? null;
      task.assignedBy = unique[0] ? actor.userId : null;
      task.updatedAt = new Date();
      await tx.em.save(task);
      for (const userId of unique) {
        if (userId === actor.userId) continue;
        await this.notifications.emit(tx.sql, {
          workspaceId,
          event: 'task_assigned',
          userId,
          title: `Task assigned: ${task.name}`,
          actorId: actor.userId,
          actionUrl: await this.taskUrl(tx, workspaceId, projectId, taskId),
          metadata: { taskId, projectId },
        });
      }
      return this.loadExtras(tx, actor, projectId, taskId);
    });
  }

  setLabels(actor: Actor, workspaceId: string, projectId: string, taskId: string, labelIds: string[]) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const unique = [...new Set(labelIds)];
      if (unique.length) {
        const found = await tx.em.find(PrjLabelRecord, {
          where: { id: In(unique), workspaceId, deletedAt: IsNull() },
        });
        if (found.length !== unique.length) throw new ValidationError({ labelIds: 'Unknown label' });
      }
      await tx.em.delete(PrjTaskLabelRecord, { taskId });
      if (unique.length) {
        await tx.em.save(unique.map((labelId) => tx.em.create(PrjTaskLabelRecord, { taskId, labelId })));
      }
      return this.loadExtras(tx, actor, projectId, taskId);
    });
  }

  setWatchers(actor: Actor, workspaceId: string, projectId: string, taskId: string, userIds: string[]) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const unique = [...new Set(userIds)];
      await tx.em.delete(PrjTaskWatcherRecord, { taskId });
      if (unique.length) {
        await tx.em.save(
          unique.map((userId) => tx.em.create(PrjTaskWatcherRecord, { taskId, userId, createdAt: new Date() })),
        );
      }
      return this.loadExtras(tx, actor, projectId, taskId);
    });
  }

  toggleWatch(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const existing = await tx.em.findOne(PrjTaskWatcherRecord, { where: { taskId, userId: actor.userId } });
      if (existing) await tx.em.delete(PrjTaskWatcherRecord, { taskId, userId: actor.userId });
      else await tx.em.save(tx.em.create(PrjTaskWatcherRecord, { taskId, userId: actor.userId, createdAt: new Date() }));
      return { watching: !existing };
    });
  }

  addLink(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    input: { toTaskId: string; kind: PrjTaskLinkRecord['kind'] },
  ) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const other = await tx.em.findOne(ProjectTaskRecord, { where: { id: input.toTaskId, deletedAt: IsNull() } });
      if (!other) throw new NotFoundError('Task', input.toTaskId);
      await this.visibleProject(tx, actor, workspaceId, other.projectId);
      if (input.toTaskId === taskId) throw new ConflictError('TASK_LINK', 'A task cannot link to itself');
      const row = tx.em.create(PrjTaskLinkRecord, {
        id: randomUUID(),
        workspaceId,
        fromTaskId: taskId,
        toTaskId: input.toTaskId,
        kind: input.kind,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return this.loadExtras(tx, actor, projectId, taskId);
    });
  }

  removeLink(actor: Actor, workspaceId: string, projectId: string, taskId: string, linkId: string) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const row = await tx.em.findOne(PrjTaskLinkRecord, { where: { id: linkId, workspaceId } });
      if (!row || (row.fromTaskId !== taskId && row.toTaskId !== taskId)) throw new NotFoundError('Link', linkId);
      await tx.em.remove(row);
    });
  }

  editComment(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    commentId: string,
    body: string,
  ) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const comment = await tx.em.findOne(PrjTaskCommentRecord, { where: { id: commentId, taskId, deletedAt: IsNull() } });
      if (!comment) throw new NotFoundError('Comment', commentId);
      if (comment.authorId !== actor.userId && !actor.isSuper && !actor.isOrgAdmin) {
        throw new AuthorizationError('FORBIDDEN', 'You can only edit your own comments');
      }
      comment.body = body;
      comment.editedAt = new Date();
      await tx.em.save(comment);
      return { id: comment.id, body: comment.body, editedAt: comment.editedAt };
    });
  }

  deleteComment(actor: Actor, workspaceId: string, projectId: string, taskId: string, commentId: string) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const comment = await tx.em.findOne(PrjTaskCommentRecord, { where: { id: commentId, taskId, deletedAt: IsNull() } });
      if (!comment) throw new NotFoundError('Comment', commentId);
      if (comment.authorId !== actor.userId && !actor.isSuper && !actor.isOrgAdmin) {
        throw new AuthorizationError('FORBIDDEN', 'You can only delete your own comments');
      }
      comment.deletedAt = new Date();
      await tx.em.save(comment);
    });
  }

  saveCommentMentions(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    commentId: string,
    mentionUserIds: string[],
  ) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const comment = await tx.em.findOne(PrjTaskCommentRecord, { where: { id: commentId, taskId, deletedAt: IsNull() } });
      if (!comment) throw new NotFoundError('Comment', commentId);
      comment.mentionUserIds = [...new Set(mentionUserIds)];
      await tx.em.save(comment);
      for (const userId of comment.mentionUserIds) {
        if (userId === actor.userId) continue;
        await this.notifications.emit(tx.sql, {
          workspaceId,
          event: 'mention',
          userId,
          title: `You were mentioned on ${task.name}`,
          body: comment.body,
          actorId: actor.userId,
          actionUrl: await this.taskUrl(tx, workspaceId, projectId, taskId),
          metadata: { taskId, projectId, commentId },
        });
      }
      return { mentionUserIds: comment.mentionUserIds };
    });
  }

  addGitLink(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    input: { provider: PrjTaskGitLinkRecord['provider']; url: string; title?: string; status?: string },
  ) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const row = tx.em.create(PrjTaskGitLinkRecord, {
        id: randomUUID(),
        taskId,
        provider: input.provider === 'other' ? providerOf(input.url) : input.provider,
        url: input.url,
        title: input.title ?? null,
        status: input.status ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      if (!row.status) {
        await this.applyGitState(tx, workspaceId, [row], {
          url: row.url,
          title: row.title,
          state: 'open',
          body: '',
        });
      }
      return row;
    });
  }

  getGitHook(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const hook = await tx.em.findOne(PrjGitHookRecord, { where: { workspaceId } });
      return hook ? { token: hook.token, href: `/api/v1/public/work/git/${hook.token}` } : null;
    });
  }

  enableGitHook(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      let hook = await tx.em.findOne(PrjGitHookRecord, { where: { workspaceId } });
      if (!hook) {
        hook = tx.em.create(PrjGitHookRecord, {
          id: randomUUID(),
          workspaceId,
          token: randomBytes(24).toString('hex'),
          createdBy: actor.userId,
          createdAt: new Date(),
        });
        await tx.em.save(hook);
      }
      return { token: hook.token, href: `/api/v1/public/work/git/${hook.token}` };
    });
  }

  handleGitWebhook(token: string, headers: Record<string, string | string[] | undefined>, body: unknown) {
    return this.orm.run(async (tx) => {
      const hook = await tx.em.findOne(PrjGitHookRecord, { where: { token } });
      if (!hook) throw new NotFoundError('Git hook');
      const event = gitEventOf(headers, body);
      if (!event) return { matched: 0, ignored: true };
      const matched = await this.applyGitState(tx, hook.workspaceId, [], event);
      return { matched, ignored: false, state: event.state };
    });
  }

  createStickyTasks(
    actor: Actor,
    workspaceId: string,
    whiteboardId: string,
    input: { projectId?: string; items: Array<{ name: string; description?: string }> },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const board = await tx.em.findOne(WhiteboardRecord, { where: { id: whiteboardId, workspaceId } });
      if (!board) throw new NotFoundError('Whiteboard', whiteboardId);
      const projectId = input.projectId ?? board.projectId;
      if (!projectId) throw new ValidationError({ projectId: 'Pick a project for these sticky notes' });
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const defaults = await this.defaultOptions(tx);
      const created = [];
      for (const item of input.items) {
        created.push(
          await this.insertTask(tx, {
            projectId,
            name: item.name,
            description: item.description ?? null,
            taskTypeId: defaults.taskTypeId,
            statusId: defaults.statusId,
            priorityId: defaults.priorityId,
            assigneeId: actor.userId,
            dueOn: null,
            estimateMinutes: null,
            createdBy: actor.userId,
          }),
        );
      }
      return { created: created.length, projectId, items: created.map((task) => ({ id: task.id, name: task.name })) };
    });
  }

  runScheduledWork() {
    return this.orm.run(async (tx) => {
      const today = new Date().toISOString().slice(0, 10);
      const due = await tx.em
        .createQueryBuilder(PrjTaskRecurrenceRecord, 'r')
        .where('r.active = true AND r.nextOn <= :today', { today })
        .getMany();
      const workspaces = [...new Set(due.map((row) => row.workspaceId))];
      for (const workspaceId of workspaces) {
        await this.runDueRecurrences(tx, workspaceId, due.find((row) => row.workspaceId === workspaceId)?.createdBy ?? '');
      }
      return { workspaces: workspaces.length, recurrences: due.length };
    });
  }

  removeGitLink(actor: Actor, workspaceId: string, projectId: string, taskId: string, linkId: string) {
    return this.orm.run(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const row = await tx.em.findOne(PrjTaskGitLinkRecord, { where: { id: linkId, taskId } });
      if (!row) throw new NotFoundError('Git link', linkId);
      await tx.em.remove(row);
    });
  }

  scheduleTask(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    taskId: string,
    input: { startOn?: string | null; dueOn?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      if (input.startOn !== undefined) task.startOn = input.startOn;
      if (input.dueOn !== undefined) task.dueOn = input.dueOn;
      if (task.startOn && task.dueOn && task.dueOn < task.startOn) {
        throw new ValidationError({ dueOn: 'Due date cannot be before the start date' });
      }
      task.updatedAt = new Date();
      const leaveWarning = await this.pmo.applyPromise(tx, workspaceId, task);
      await tx.em.save(task);
      return { id: task.id, startOn: task.startOn, dueOn: task.dueOn, promiseOn: task.promiseOn, leaveWarning };
    });
  }

  listTemplates(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjTaskTemplateRecord, {
        where: { workspaceId, deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      return pageItems(items, query);
    });
  }

  createTemplate(
    actor: Actor,
    workspaceId: string,
    input: {
      name: string;
      description?: string;
      projectId?: string | null;
      taskTypeId?: string | null;
      priorityId?: string | null;
      estimateMinutes?: number | null;
      checklist?: string[];
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (input.projectId) await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjTaskTemplateRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId ?? null,
        name: input.name,
        description: input.description ?? null,
        taskTypeId: input.taskTypeId ?? null,
        priorityId: input.priorityId ?? null,
        estimateMinutes: input.estimateMinutes ?? null,
        checklist: input.checklist ?? [],
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  applyTemplate(actor: Actor, workspaceId: string, templateId: string, projectId: string) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const template = await tx.em.findOne(PrjTaskTemplateRecord, {
        where: { id: templateId, workspaceId, deletedAt: IsNull() },
      });
      if (!template) throw new NotFoundError('Template', templateId);
      const defaults = await this.defaultOptions(tx);
      const task = await this.insertTask(tx, {
        projectId,
        name: template.name,
        description: template.description,
        taskTypeId: template.taskTypeId ?? defaults.taskTypeId,
        statusId: defaults.statusId,
        priorityId: template.priorityId ?? defaults.priorityId,
        assigneeId: actor.userId,
        estimateMinutes: template.estimateMinutes,
        createdBy: actor.userId,
      });
      for (const [index, label] of (template.checklist ?? []).entries()) {
        await tx.em.save(
          tx.em.create(ProjectTaskCheckRecord, {
            id: randomUUID(),
            taskId: task.id,
            label,
            done: false,
            position: index,
            createdAt: new Date(),
          }),
        );
      }
      return task;
    });
  }

  listRecurrences(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      await this.runDueRecurrences(tx, workspaceId, actor.userId);
      const items = await tx.em.find(PrjTaskRecurrenceRecord, {
        where: { workspaceId },
        order: { nextOn: 'ASC' },
      });
      return pageItems(items, query);
    });
  }

  createRecurrence(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      sourceTaskId?: string | null;
      name: string;
      description?: string;
      cadence: 'daily' | 'weekly' | 'monthly';
      intervalN?: number;
      nextOn: string;
      assigneeId?: string | null;
      taskTypeId: string;
      priorityId: string;
      statusId: string;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjTaskRecurrenceRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        sourceTaskId: input.sourceTaskId ?? null,
        name: input.name,
        description: input.description ?? null,
        cadence: input.cadence,
        intervalN: input.intervalN ?? 1,
        nextOn: input.nextOn,
        assigneeId: input.assigneeId ?? null,
        taskTypeId: input.taskTypeId,
        priorityId: input.priorityId,
        statusId: input.statusId,
        active: true,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  listReleases(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const board = await this.listReleasesOn(tx, workspaceId, projectId);
      const shipped = board.items.filter((row) => row.status === 'shipped');
      const upcoming = board.items.filter((row) => row.status !== 'shipped' && row.status !== 'cancelled');
      const filtered =
        query.status === 'shipped' ? shipped : query.status === 'open' ? upcoming : board.items;
      return {
        ...pageItems(filtered, query),
        summary: {
          shipped: shipped.length,
          open: upcoming.length,
          tasks: board.items.reduce((sum, row) => sum + row.taskCount, 0),
        },
      };
    });
  }

  createRelease(
    actor: Actor,
    workspaceId: string,
    input: {
      name: string;
      projectId?: string | null;
      version?: string | null;
      status?: PrjReleaseRecord['status'];
      targetOn?: string | null;
      notes?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (input.projectId) await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjReleaseRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId ?? null,
        name: input.name,
        version: input.version ?? null,
        status: input.status ?? 'planned',
        targetOn: input.targetOn ?? null,
        notes: input.notes ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  updateRelease(
    actor: Actor,
    workspaceId: string,
    releaseId: string,
    input: {
      name?: string;
      projectId?: string | null;
      version?: string | null;
      status?: PrjReleaseRecord['status'];
      targetOn?: string | null;
      notes?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjReleaseRecord, { where: { id: releaseId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Release', releaseId);
      if (input.name !== undefined) row.name = input.name;
      if (input.projectId !== undefined) row.projectId = input.projectId;
      if (input.version !== undefined) row.version = input.version;
      if (input.status !== undefined) row.status = input.status;
      if (input.targetOn !== undefined) row.targetOn = input.targetOn;
      if (input.notes !== undefined) row.notes = input.notes;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return row;
    });
  }

  setReleaseTasks(actor: Actor, workspaceId: string, releaseId: string, taskIds: string[]) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const release = await tx.em.findOne(PrjReleaseRecord, { where: { id: releaseId, workspaceId, deletedAt: IsNull() } });
      if (!release) throw new NotFoundError('Release', releaseId);
      await tx.em.delete(PrjReleaseTaskRecord, { releaseId });
      if (taskIds.length) {
        await tx.em.save(taskIds.map((taskId) => tx.em.create(PrjReleaseTaskRecord, { releaseId, taskId })));
      }
      return this.listReleasesOn(tx, workspaceId);
    });
  }

  captureSprintSnapshot(workspaceId: string, sprintId: string) {
    return this.orm.run(async (tx) => {
      const sprint = await tx.em.findOne(PrjSprintRecord, { where: { id: sprintId, workspaceId, deletedAt: IsNull() } });
      if (!sprint) return null;
      const tasks = await tx.em.find(ProjectTaskRecord, { where: { sprintId, deletedAt: IsNull() } });
      const remaining = tasks.filter((task) => task.completedAt === null);
      const today = new Date().toISOString().slice(0, 10);
      const existing = await tx.em.findOne(PrjSprintSnapshotRecord, { where: { sprintId, capturedOn: today } });
      const row =
        existing ??
        tx.em.create(PrjSprintSnapshotRecord, {
          id: randomUUID(),
          sprintId,
          capturedOn: today,
        });
      row.remainingPoints = remaining.reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
      row.completedPoints = tasks
        .filter((task) => task.completedAt !== null)
        .reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
      row.remainingTasks = remaining.length;
      await tx.em.save(row);
      return row;
    });
  }

  sprintBurndown(actor: Actor, workspaceId: string, sprintId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const sprint = await tx.em.findOne(PrjSprintRecord, { where: { id: sprintId, workspaceId, deletedAt: IsNull() } });
      if (!sprint) throw new NotFoundError('Sprint', sprintId);
      const tasks = await tx.em.find(ProjectTaskRecord, { where: { sprintId, deletedAt: IsNull() } });
      const remaining = tasks.filter((task) => task.completedAt === null);
      const today = new Date().toISOString().slice(0, 10);
      const existing = await tx.em.findOne(PrjSprintSnapshotRecord, { where: { sprintId, capturedOn: today } });
      const row =
        existing ??
        tx.em.create(PrjSprintSnapshotRecord, {
          id: randomUUID(),
          sprintId,
          capturedOn: today,
        });
      row.remainingPoints = remaining.reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
      row.completedPoints = tasks
        .filter((task) => task.completedAt !== null)
        .reduce((sum, task) => sum + (task.storyPoints ?? 0), 0);
      row.remainingTasks = remaining.length;
      await tx.em.save(row);
      const points = await tx.em.find(PrjSprintSnapshotRecord, {
        where: { sprintId },
        order: { capturedOn: 'ASC' },
      });
      return { sprint, points };
    });
  }

  velocity(actor: Actor, workspaceId: string, projectId?: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const sprints = await tx.em.find(PrjSprintRecord, {
        where: {
          workspaceId,
          status: 'completed',
          deletedAt: IsNull(),
          ...(projectId ? { projectId } : {}),
        },
        order: { endOn: 'DESC' },
        take: 12,
      });
      const items = [];
      for (const sprint of sprints) {
        const tasks = await tx.em.find(ProjectTaskRecord, { where: { sprintId: sprint.id, deletedAt: IsNull() } });
        items.push({
          sprintId: sprint.id,
          name: sprint.name,
          projectId: sprint.projectId,
          committedPoints: tasks.reduce((sum, task) => sum + (task.storyPoints ?? 0), 0),
          completedPoints: tasks
            .filter((task) => task.completedAt !== null)
            .reduce((sum, task) => sum + (task.storyPoints ?? 0), 0),
        });
      }
      const average =
        items.length === 0 ? 0 : Math.round(items.reduce((sum, row) => sum + row.completedPoints, 0) / items.length);
      return { items, average };
    });
  }

  workload(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
      const projectIds = projects.map((row) => row.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const open = tasks.filter((task) => task.completedAt === null);
      const assignees = open.length
        ? await tx.em.find(PrjTaskAssigneeRecord, { where: { taskId: In(open.map((task) => task.id)) } })
        : [];
      const userIds = [
        ...new Set([...open.map((task) => task.assigneeId).filter(Boolean), ...assignees.map((row) => row.userId)]),
      ] as string[];
      const people = await this.people(tx, userIds);
      const weekStart = startOfWeek(new Date());
      const weekEnd = addDays(weekStart, 6);
      const employees = userIds.length
        ? await tx.em.find(PeoEmployeeRecord, { where: { workspaceId, userId: In(userIds), deletedAt: IsNull() } })
        : [];
      const leave = employees.length
        ? await tx.em
            .createQueryBuilder(PeoLeaveRequestRecord, 'l')
            .where('l.workspaceId = :workspaceId AND l.status = :status AND l.employeeId IN (:...ids)', {
              workspaceId,
              status: 'approved',
              ids: employees.map((row) => row.id),
            })
            .andWhere('l.startDate <= :weekEnd AND l.endDate >= :weekStart', {
              weekStart: isoDate(weekStart),
              weekEnd: isoDate(weekEnd),
            })
            .getMany()
        : [];

      const rows = userIds.map((userId) => {
        const owned = open.filter(
          (task) => task.assigneeId === userId || assignees.some((row) => row.taskId === task.id && row.userId === userId),
        );
        const employee = employees.find((row) => row.userId === userId);
        const leaveDays = employee
          ? leave
              .filter((row) => row.employeeId === employee.id)
              .reduce((sum, row) => sum + overlapDays(row.startDate, row.endDate, isoDate(weekStart), isoDate(weekEnd)), 0)
          : 0;
        const capacityMinutes = Math.max(0, 5 - leaveDays) * 8 * 60;
        const assignedMinutes = owned.reduce((sum, task) => sum + (task.estimateMinutes ?? 60), 0);
        return {
          userId,
          person: people.get(userId) ?? null,
          openTasks: owned.length,
          assignedMinutes,
          leaveDays,
          capacityMinutes,
          loadPercent: capacityMinutes === 0 ? 100 : Math.round((assignedMinutes / capacityMinutes) * 100),
        };
      });
      const items = rows.sort((a, b) => b.loadPercent - a.loadPercent);
      return {
        weekStart: isoDate(weekStart),
        weekEnd: isoDate(weekEnd),
        ...pageItems(items, query),
        summary: {
          people: items.length,
          overloaded: items.filter((row) => row.loadPercent > 100).length,
          openTasks: items.reduce((sum, row) => sum + row.openTasks, 0),
          leaveDays: items.reduce((sum, row) => sum + row.leaveDays, 0),
        },
      };
    });
  }

  listSavedViews(actor: Actor, workspaceId: string, surface?: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjSavedViewRecord, {
        where: {
          workspaceId,
          userId: actor.userId,
          ...(surface ? { surface: surface as PrjSavedViewRecord['surface'] } : {}),
        },
        order: { createdAt: 'DESC' },
      });
      return { items };
    });
  }

  createSavedView(
    actor: Actor,
    workspaceId: string,
    input: { name: string; surface: PrjSavedViewRecord['surface']; filters?: Record<string, unknown> },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = tx.em.create(PrjSavedViewRecord, {
        id: randomUUID(),
        workspaceId,
        userId: actor.userId,
        name: input.name,
        surface: input.surface,
        filters: input.filters ?? {},
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  deleteSavedView(actor: Actor, workspaceId: string, viewId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjSavedViewRecord, { where: { id: viewId, workspaceId, userId: actor.userId } });
      if (!row) throw new NotFoundError('Saved view', viewId);
      await tx.em.remove(row);
    });
  }

  listIntakeInbox(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const forms = await tx.em.find(PrjIntakeFormRecord, { where: { workspaceId, deletedAt: IsNull() } });
      const formIds = forms.map((form) => form.id);
      const submissions = formIds.length
        ? await tx.em.find(PrjIntakeSubmissionRecord, {
            where: { formId: In(formIds) },
            order: { createdAt: 'DESC' },
          })
        : [];
      const formById = new Map(forms.map((form) => [form.id, form]));
      const items = submissions.map((row) => {
        const form = formById.get(row.formId);
        return {
          id: row.id,
          formId: row.formId,
          formName: form?.name ?? 'Intake',
          projectId: form?.projectId ?? null,
          taskId: row.taskId,
          title: row.title,
          body: row.body,
          submitterName: row.submitterName,
          submitterEmail: row.submitterEmail,
          triageStatus: row.triageStatus ?? 'new',
          createdAt: row.createdAt,
        };
      });
      return pageItems(items, query);
    });
  }

  triageIntake(actor: Actor, workspaceId: string, submissionId: string, status: 'accepted' | 'declined') {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjIntakeSubmissionRecord, { where: { id: submissionId } });
      if (!row) throw new NotFoundError('Intake submission', submissionId);
      const form = await tx.em.findOne(PrjIntakeFormRecord, { where: { id: row.formId, workspaceId, deletedAt: IsNull() } });
      if (!form) throw new NotFoundError('Intake submission', submissionId);
      row.triageStatus = status;
      await tx.em.save(row);
      return row;
    });
  }

  ganttBoard(actor: Actor, workspaceId: string, projectId?: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const projects = await tx.em.find(ProjectRecord, {
        where: { workspaceId, deletedAt: IsNull(), ...(projectId ? { id: projectId } : {}) },
      });
      const visible: ProjectRecord[] = [];
      for (const project of projects) {
        try {
          await this.visibleProject(tx, actor, workspaceId, project.id);
          visible.push(project);
        } catch {
          // Skip projects this actor cannot open.
        }
      }
      const projectIds = visible.map((project) => project.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const taskIds = tasks.map((task) => task.id);
      const checks = taskIds.length ? await tx.em.find(ProjectTaskCheckRecord, { where: { taskId: In(taskIds) } }) : [];
      const links = taskIds.length
        ? await tx.em.find(PrjTaskLinkRecord, { where: [{ fromTaskId: In(taskIds) }, { toTaskId: In(taskIds) }] })
        : [];
      const children = new Map<string, ProjectTaskRecord[]>();
      for (const task of tasks) {
        if (!task.parentId) continue;
        const bucket = children.get(task.parentId) ?? [];
        bucket.push(task);
        children.set(task.parentId, bucket);
      }
      const checksByTask = new Map<string, ProjectTaskCheckRecord[]>();
      for (const check of checks) {
        const bucket = checksByTask.get(check.taskId) ?? [];
        bucket.push(check);
        checksByTask.set(check.taskId, bucket);
      }
      const projectName = new Map(visible.map((project) => [project.id, project.name]));
      const people = await this.people(
        tx,
        tasks.map((task) => task.assigneeId).filter((id): id is string => Boolean(id)),
      );
      const dependsOn = new Map(tasks.map((task) => [task.id, [] as string[]]));
      for (const link of links) {
        if (link.kind === 'blocks') dependsOn.get(link.toTaskId)?.push(link.fromTaskId);
        if (link.kind === 'blocked_by') dependsOn.get(link.fromTaskId)?.push(link.toTaskId);
      }
      const path = criticalPath(
        tasks.map((task) => ({
          id: task.id,
          startOn: task.startOn,
          dueOn: task.dueOn,
          dependsOn: dependsOn.get(task.id) ?? [],
        })),
      );
      const baselines = projectIds.length
        ? await tx.em.find(PrjBaselineRecord, { where: { projectId: In(projectIds), isCurrent: true } })
        : [];
      const baselineIds = baselines.map((row) => row.id);
      const baselineTasks = baselineIds.length
        ? await tx.em.find(PrjBaselineTaskRecord, { where: { baselineId: In(baselineIds) } })
        : [];
      const baselineByTask = new Map(baselineTasks.map((row) => [row.taskId, row]));
      return {
        items: tasks.map((task) => {
          const kids = children.get(task.id) ?? [];
          const taskChecks = checksByTask.get(task.id) ?? [];
          const progress =
            kids.length > 0
              ? Math.round((kids.filter((child) => child.completedAt).length / kids.length) * 100)
              : taskChecks.length > 0
                ? Math.round((taskChecks.filter((check) => check.done).length / taskChecks.length) * 100)
                : task.completedAt
                  ? 100
                  : task.startedAt
                    ? 50
                    : 0;
          const person = task.assigneeId ? people.get(task.assigneeId) : undefined;
          const baseline = baselineByTask.get(task.id);
          const pathRow = path.get(task.id);
          return {
            id: task.id,
            projectId: task.projectId,
            projectName: projectName.get(task.projectId) ?? 'Project',
            name: task.name,
            assignee: person ? `${person.firstName} ${person.lastName}`.trim() : null,
            startOn: task.startOn,
            dueOn: task.dueOn,
            progress,
            description: task.description,
            dependsOn: dependsOn.get(task.id) ?? [],
            milestone: task.milestone,
            critical: pathRow?.critical ?? false,
            slackDays: pathRow?.slackDays ?? 0,
            baselineStartOn: baseline?.startOn ?? null,
            baselineDueOn: baseline?.dueOn ?? null,
            slipDays: slipDays(task.dueOn, baseline?.dueOn ?? null),
          };
        }),
        links: links
          .filter((link) => link.kind === 'blocks' || link.kind === 'blocked_by')
          .map((link) => ({
            id: link.id,
            fromTaskId: link.kind === 'blocks' ? link.fromTaskId : link.toTaskId,
            toTaskId: link.kind === 'blocks' ? link.toTaskId : link.fromTaskId,
            kind: 'blocks' as const,
          })),
      };
    });
  }

  listIntakeForms(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjIntakeFormRecord, {
        where: { workspaceId, deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      return pageItems(items, query);
    });
  }

  createIntakeForm(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      name: string;
      instructions?: string;
      taskTypeId: string;
      priorityId: string;
      statusId: string;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjIntakeFormRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        name: input.name,
        token: randomBytes(24).toString('hex'),
        instructions: input.instructions ?? null,
        taskTypeId: input.taskTypeId,
        priorityId: input.priorityId,
        statusId: input.statusId,
        active: true,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return row;
    });
  }

  publicIntakeForm(token: string) {
    return this.orm.read(async (tx) => {
      const form = await tx.em.findOne(PrjIntakeFormRecord, { where: { token, active: true, deletedAt: IsNull() } });
      if (!form) throw new NotFoundError('Intake form');
      const project = await tx.em.findOne(ProjectRecord, { where: { id: form.projectId, deletedAt: IsNull() } });
      return {
        name: form.name,
        instructions: form.instructions,
        projectName: project?.name ?? 'Project',
      };
    });
  }

  submitIntake(token: string, input: { title: string; body?: string; submitterName?: string; submitterEmail?: string }) {
    return this.orm.run(async (tx) => {
      const form = await tx.em.findOne(PrjIntakeFormRecord, { where: { token, active: true, deletedAt: IsNull() } });
      if (!form) throw new NotFoundError('Intake form');
      const task = await this.insertTask(tx, {
        projectId: form.projectId,
        name: input.title,
        description: [input.body, input.submitterName, input.submitterEmail].filter(Boolean).join('\n'),
        taskTypeId: form.taskTypeId,
        statusId: form.statusId,
        priorityId: form.priorityId,
        assigneeId: null,
        estimateMinutes: null,
        createdBy: form.createdBy,
      });
      await tx.em.save(
        tx.em.create(PrjIntakeSubmissionRecord, {
          id: randomUUID(),
          formId: form.id,
          taskId: task.id,
          submitterName: input.submitterName ?? null,
          submitterEmail: input.submitterEmail ?? null,
          title: input.title,
          body: input.body ?? null,
          createdAt: new Date(),
          triageStatus: 'new',
        }),
      );
      return { taskId: task.id };
    });
  }

  importTasks(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    rows: Array<{ name: string; description?: string; dueOn?: string; assigneeEmail?: string }>,
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const defaults = await this.defaultOptions(tx);
      const created = [];
      for (const row of rows) {
        let assigneeId: string | null = null;
        if (row.assigneeEmail) {
          const user = await tx.em.findOne(UserRecord, { where: { email: row.assigneeEmail } });
          assigneeId = user?.id ?? null;
        }
        created.push(
          await this.insertTask(tx, {
            projectId,
            name: row.name,
            description: row.description ?? null,
            taskTypeId: defaults.taskTypeId,
            statusId: defaults.statusId,
            priorityId: defaults.priorityId,
            assigneeId,
            dueOn: row.dueOn ?? null,
            estimateMinutes: null,
            createdBy: actor.userId,
          }),
        );
      }
      return { created: created.length, items: created };
    });
  }

  private async insertTask(
    tx: OrmTx,
    input: {
      projectId: string;
      name: string;
      description: string | null;
      taskTypeId: string;
      statusId: string;
      priorityId: string;
      assigneeId: string | null;
      dueOn?: string | null;
      estimateMinutes: number | null;
      createdBy: string;
    },
  ) {
    const task = tx.em.create(ProjectTaskRecord, {
      id: randomUUID(),
      projectId: input.projectId,
      parentId: null,
      name: input.name,
      description: input.description,
      taskTypeId: input.taskTypeId,
      statusId: input.statusId,
      priorityId: input.priorityId,
      assigneeId: input.assigneeId,
      assignedBy: input.assigneeId ? input.createdBy : null,
      startOn: null,
      dueOn: input.dueOn ?? null,
      promiseOn: input.dueOn ?? null,
      milestone: false,
      startedAt: null,
      completedAt: null,
      estimateMinutes: input.estimateMinutes,
      blockedReason: null,
      position: 0,
      sprintId: null,
      storyPoints: null,
      customFields: {},
      createdBy: input.createdBy,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });
    await tx.em.save(task);
    if (input.assigneeId) {
      await tx.em.save(
        tx.em.create(PrjTaskAssigneeRecord, {
          taskId: task.id,
          userId: input.assigneeId,
          assignedBy: input.createdBy,
          createdAt: new Date(),
        }),
      );
    }
    return task;
  }

  private async runDueRecurrences(tx: OrmTx, workspaceId: string, actorId: string) {
    const today = new Date().toISOString().slice(0, 10);
    const due = await tx.em
      .createQueryBuilder(PrjTaskRecurrenceRecord, 'r')
      .where('r.workspaceId = :workspaceId AND r.active = true AND r.nextOn <= :today', { workspaceId, today })
      .getMany();
    for (const row of due) {
      await this.insertTask(tx, {
        projectId: row.projectId,
        name: row.name,
        description: row.description,
        taskTypeId: row.taskTypeId,
        statusId: row.statusId,
        priorityId: row.priorityId,
        assigneeId: row.assigneeId,
        dueOn: row.nextOn,
        estimateMinutes: null,
        createdBy: row.createdBy || actorId,
      });
      row.nextOn = nextDate(row.nextOn, row.cadence, row.intervalN);
      await tx.em.save(row);
    }
  }

  private async applyGitState(
    tx: OrmTx,
    workspaceId: string,
    seeded: PrjTaskGitLinkRecord[],
    event: { url: string; title: string | null; state: 'open' | 'merged' | 'closed'; body: string },
  ) {
    const url = normalizeGitUrl(event.url);
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const projectIds = projects.map((row) => row.id);
    const tasks = projectIds.length
      ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
      : [];
    const taskIds = tasks.map((task) => task.id);
    const links = taskIds.length ? await tx.em.find(PrjTaskGitLinkRecord, { where: { taskId: In(taskIds) } }) : [];
    const matched = [
      ...seeded,
      ...links.filter((link) => normalizeGitUrl(link.url) === url),
    ];
    const mentioned = tasksFromGitBody(event.body).filter((id) => taskIds.includes(id));
    for (const taskId of mentioned) {
      if (matched.some((link) => link.taskId === taskId && normalizeGitUrl(link.url) === url)) continue;
      const created = tx.em.create(PrjTaskGitLinkRecord, {
        id: randomUUID(),
        taskId,
        provider: providerOf(event.url),
        url: event.url,
        title: event.title,
        status: event.state,
        createdBy: tasks.find((task) => task.id === taskId)?.createdBy ?? matched[0]?.createdBy ?? '',
        createdAt: new Date(),
      });
      if (!created.createdBy) continue;
      await tx.em.save(created);
      matched.push(created);
    }
    const unique = new Map(matched.map((link) => [link.id, link]));
    const reviewId = await this.statusId(tx, ['ready-to-deploy', 'in-review', 'in_review', 'review'], ['ready to deploy', 'in review', 'review']);
    const activeId = await this.statusId(tx, ['active'], ['active']);
    const doneId = await this.statusId(tx, ['completed'], ['completed', 'done']);
    for (const link of unique.values()) {
      link.status = event.state;
      if (event.title) link.title = event.title;
      await tx.em.save(link);
      const task = tasks.find((row) => row.id === link.taskId);
      if (!task) continue;
      if (event.state === 'open') {
        task.startedAt = task.startedAt ?? new Date();
        if (reviewId) task.statusId = reviewId;
        else if (activeId) task.statusId = activeId;
      }
      if (event.state === 'merged') {
        task.completedAt = task.completedAt ?? new Date();
        if (doneId) task.statusId = doneId;
      }
      task.updatedAt = new Date();
      await tx.em.save(task);
    }
    return unique.size;
  }

  private async statusId(tx: OrmTx, codes: string[], names: string[]) {
    const options = await tx.em.find(CfgOptionRecord, { where: { kind: 'status', deletedAt: IsNull() } });
    return (
      options.find((row) => codes.includes(row.code))?.id ??
      options.find((row) => names.includes(row.name.trim().toLowerCase()))?.id ??
      null
    );
  }

  private async defaultOptions(tx: OrmTx) {
    const options = await tx.em.find(CfgOptionRecord, { where: { deletedAt: IsNull() } });
    const pick = (kind: string, code: string) =>
      options.find((row) => row.kind === kind && row.code === code && row.organizationId === null)?.id ??
      options.find((row) => row.kind === kind && row.code === code)?.id;
    const taskTypeId = pick('task_type', 'task');
    const statusId = pick('status', 'planned');
    const priorityId = pick('priority', 'medium');
    if (!taskTypeId || !statusId || !priorityId) {
      throw new ValidationError({ options: 'Default task options are missing' });
    }
    return { taskTypeId, statusId, priorityId };
  }

  private async loadExtras(tx: OrmTx, actor: Actor, projectId: string, taskId: string) {
    const task = await tx.em.findOne(ProjectTaskRecord, { where: { id: taskId, projectId, deletedAt: IsNull() } });
    if (!task) throw new NotFoundError('Task', taskId);
    const [assignees, labels, watchers, links, gitLinks, comments] = await Promise.all([
      tx.em.find(PrjTaskAssigneeRecord, { where: { taskId } }),
      tx.em.find(PrjTaskLabelRecord, { where: { taskId } }),
      tx.em.find(PrjTaskWatcherRecord, { where: { taskId } }),
      tx.em.find(PrjTaskLinkRecord, { where: [{ fromTaskId: taskId }, { toTaskId: taskId }] }),
      tx.em.find(PrjTaskGitLinkRecord, { where: { taskId }, order: { createdAt: 'DESC' } }),
      tx.em.find(PrjTaskCommentRecord, { where: { taskId, deletedAt: IsNull() }, order: { createdAt: 'ASC' } }),
    ]);
    const peopleIds = [
      ...assignees.map((row) => row.userId),
      ...watchers.map((row) => row.userId),
      ...comments.flatMap((row) => row.mentionUserIds ?? []),
    ];
    const people = await this.people(tx, peopleIds);
    const labelRows = labels.length
      ? await tx.em.find(PrjLabelRecord, { where: { id: In(labels.map((row) => row.labelId)), deletedAt: IsNull() } })
      : [];
    const relatedIds = [...new Set(links.flatMap((row) => [row.fromTaskId, row.toTaskId]).filter((id) => id !== taskId))];
    const relatedTasks = relatedIds.length
      ? await tx.em.find(ProjectTaskRecord, { where: { id: In(relatedIds), deletedAt: IsNull() } })
      : [];
    return {
      taskId: task.id,
      customFields: task.customFields ?? {},
      assignees: assignees.map((row) => people.get(row.userId)).filter(Boolean),
      labels: labelRows,
      watchers: watchers.map((row) => people.get(row.userId)).filter(Boolean),
      watching: watchers.some((row) => row.userId === actor.userId),
      links: links.map((row) => {
        const otherId = row.fromTaskId === taskId ? row.toTaskId : row.fromTaskId;
        const other = relatedTasks.find((item) => item.id === otherId);
        return {
          id: row.id,
          kind: row.kind,
          direction: row.fromTaskId === taskId ? 'out' : 'in',
          taskId: otherId,
          name: other?.name ?? 'Task',
          projectId: other?.projectId ?? projectId,
        };
      }),
      gitLinks,
      comments: comments.map((row) => ({
        id: row.id,
        mentionUserIds: row.mentionUserIds ?? [],
        mentions: (row.mentionUserIds ?? []).map((id) => people.get(id)).filter(Boolean),
      })),
    };
  }

  private async listReleasesOn(tx: OrmTx, workspaceId: string, projectId?: string) {
    const items = await tx.em.find(PrjReleaseRecord, {
      where: {
        workspaceId,
        deletedAt: IsNull(),
        ...(projectId ? { projectId } : {}),
      },
      order: { targetOn: 'ASC', createdAt: 'DESC' },
    });
    const links = items.length
      ? await tx.em.find(PrjReleaseTaskRecord, { where: { releaseId: In(items.map((row) => row.id)) } })
      : [];
    const taskIds = [...new Set(links.map((row) => row.taskId))];
    const tasks = taskIds.length
      ? await tx.em.find(ProjectTaskRecord, { where: { id: In(taskIds), deletedAt: IsNull() } })
      : [];
    return {
      items: items.map((row) => {
        const releaseTasks = links
          .filter((link) => link.releaseId === row.id)
          .map((link) => tasks.find((task) => task.id === link.taskId))
          .filter((task): task is ProjectTaskRecord => Boolean(task));
        const done = releaseTasks.filter((task) => task.completedAt !== null).length;
        return {
          ...row,
          taskCount: releaseTasks.length,
          doneCount: done,
          progress: releaseTasks.length ? Math.round((done / releaseTasks.length) * 100) : 0,
          tasks: releaseTasks.map((task) => ({ id: task.id, name: task.name, projectId: task.projectId })),
        };
      }),
    };
  }

  private async requireTask(tx: OrmTx, actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    await this.visibleProject(tx, actor, workspaceId, projectId);
    const task = await tx.em.findOne(ProjectTaskRecord, { where: { id: taskId, projectId, deletedAt: IsNull() } });
    if (!task) throw new NotFoundError('Task', taskId);
    return task;
  }

  private async visibleProject(tx: OrmTx, actor: Actor, workspaceId: string, projectId: string) {
    await this.workspaceVisible(tx, actor, workspaceId);
    const project = await this.projects.findInWorkspace(tx.sql, workspaceId, projectId);
    if (!project) throw new NotFoundError('Project', projectId);
    const access = await this.projects.workspaceAccess(tx.sql, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || access.memberRole === 'admin';
    if (!privileged && !(await this.projects.canOpenProject(tx.sql, projectId, actor.userId))) {
      throw new NotFoundError('Project', projectId);
    }
    return project;
  }

  private async workspaceVisible(tx: OrmTx, actor: Actor, workspaceId: string) {
    const access = await this.projects.workspaceAccess(tx.sql, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || access.memberRole === 'admin';
    if (!access.sameOrganization && !actor.isSuper) throw new NotFoundError('Workspace', workspaceId);
    if (access.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }

  private async requireAssignable(tx: OrmTx, projectId: string, userId: string, actorUserId: string) {
    if (userId === actorUserId) return;
    if (!(await this.projects.canOpenProject(tx.sql, projectId, userId))) {
      throw new AuthorizationError('FORBIDDEN', 'Assign tasks only to people on this project or its teams');
    }
  }

  private async people(tx: OrmTx, ids: string[]) {
    const unique = [...new Set(ids.filter(Boolean))];
    const map = new Map<string, Person>();
    if (!unique.length) return map;
    const users = await tx.em.find(UserRecord, { where: { id: In(unique) } });
    for (const user of users) {
      map.set(user.id, { id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email });
    }
    return map;
  }

  private async taskUrl(tx: OrmTx, workspaceId: string, projectId: string, taskId: string) {
    const rows = await tx.sql.query<{ organizationId: string }>(
      `SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`,
      [workspaceId],
    );
    const org = rows[0]?.organizationId;
    return org ? `/org/${org}/w/${workspaceId}/work/projects/${projectId}/tasks/${taskId}` : null;
  }
}

function startOfWeek(date: Date) {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = copy.getUTCDay();
  copy.setUTCDate(copy.getUTCDate() - ((day + 6) % 7));
  return copy;
}

function addDays(date: Date, days: number) {
  const copy = new Date(date);
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function overlapDays(start: string, end: string, weekStart: string, weekEnd: string) {
  const from = start > weekStart ? start : weekStart;
  const to = end < weekEnd ? end : weekEnd;
  if (to < from) return 0;
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
}

function nextDate(current: string, cadence: 'daily' | 'weekly' | 'monthly', intervalN: number) {
  const date = new Date(`${current}T00:00:00Z`);
  if (cadence === 'daily') date.setUTCDate(date.getUTCDate() + intervalN);
  if (cadence === 'weekly') date.setUTCDate(date.getUTCDate() + intervalN * 7);
  if (cadence === 'monthly') date.setUTCMonth(date.getUTCMonth() + intervalN);
  return date.toISOString().slice(0, 10);
}

function normalizeGitUrl(url: string) {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function providerOf(url: string): PrjTaskGitLinkRecord['provider'] {
  const value = url.toLowerCase();
  if (value.includes('gitlab')) return 'gitlab';
  if (value.includes('bitbucket')) return 'bitbucket';
  if (value.includes('github')) return 'github';
  return 'other';
}

function headerOf(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function gitEventOf(
  headers: Record<string, string | string[] | undefined>,
  body: unknown,
): { url: string; title: string | null; state: 'open' | 'merged' | 'closed'; body: string } | null {
  if (!body || typeof body !== 'object') return null;
  const payload = body as Record<string, unknown>;
  const githubEvent = headerOf(headers, 'x-github-event');
  const gitlabEvent = headerOf(headers, 'x-gitlab-event');
  if (githubEvent === 'ping') return null;
  if (payload.pull_request && typeof payload.pull_request === 'object') {
    const pr = payload.pull_request as Record<string, unknown>;
    const url = typeof pr.html_url === 'string' ? pr.html_url : '';
    if (!url) return null;
    const merged = pr.merged === true;
    const action = typeof payload.action === 'string' ? payload.action : '';
    const state = merged || action === 'closed' && merged ? 'merged' : action === 'closed' || pr.state === 'closed' ? (merged ? 'merged' : 'closed') : 'open';
    return {
      url,
      title: typeof pr.title === 'string' ? pr.title : null,
      state: merged ? 'merged' : state,
      body: typeof pr.body === 'string' ? pr.body : '',
    };
  }
  if (gitlabEvent === 'Merge Request Hook' || payload.object_kind === 'merge_request') {
    const attrs = payload.object_attributes && typeof payload.object_attributes === 'object'
      ? (payload.object_attributes as Record<string, unknown>)
      : {};
    const url = typeof attrs.url === 'string' ? attrs.url : '';
    if (!url) return null;
    const action = typeof attrs.action === 'string' ? attrs.action : '';
    const merged = action === 'merge' || attrs.state === 'merged';
    return {
      url,
      title: typeof attrs.title === 'string' ? attrs.title : null,
      state: merged ? 'merged' : action === 'close' || attrs.state === 'closed' ? 'closed' : 'open',
      body: typeof attrs.description === 'string' ? attrs.description : '',
    };
  }
  return null;
}

function tasksFromGitBody(body: string) {
  const ids = new Set<string>();
  const pattern = /\/work\/projects\/[0-9a-f-]{36}\/tasks\/([0-9a-f-]{36})/gi;
  for (const match of body.matchAll(pattern)) {
    if (match[1]) ids.add(match[1].toLowerCase());
  }
  return [...ids];
}
