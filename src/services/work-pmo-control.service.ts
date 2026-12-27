import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import { MemberRecord } from '../persistence/member.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import { PrjTaskLinkRecord } from '../persistence/work-capability.records.js';
import { PeoTimesheetEntryRecord } from '../persistence/work-planning.records.js';
import {
  PrjBaselineRecord,
  PrjBaselineTaskRecord,
  PrjChangeRequestRecord,
  PrjCharterRecord,
  PrjLessonRecord,
  PrjMeetingActionRecord,
  PrjMeetingRecord,
  PrjRaciRecord,
  PrjStageGateRecord,
  PrjStakeholderRecord,
} from '../persistence/work-pmo-control.records.js';
import { PrjRaidItemRecord, PrjStatusUpdateRecord, PrjWorkAlertRecord, PrjWorkRuleRecord } from '../persistence/work-pmo.records.js';
import { activeFreeze } from './work-pmo-delivery.service.js';
import { pageItems, type WorkListQuery } from './work-page.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { criticalPath, plannedPercent, slipDays } from './work-schedule.js';

export class WorkPmoControlService {
  private readonly projects = new ProjectRepository();

  constructor(private readonly orm: OrmUnitOfWork) {}

  listSchedule(actor: Actor, workspaceId: string, projectId?: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter((row) =>
        visible.has(row.id) && (!projectId || row.id === projectId),
      );
      const projectIds = projects.map((row) => row.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const taskIds = tasks.map((task) => task.id);
      const links = taskIds.length
        ? await tx.em.find(PrjTaskLinkRecord, { where: [{ fromTaskId: In(taskIds) }, { toTaskId: In(taskIds) }] })
        : [];
      const dependsOn = this.dependsOnMap(tasks, links);
      const path = criticalPath(
        tasks.map((task) => ({
          id: task.id,
          startOn: task.startOn,
          dueOn: task.dueOn,
          dependsOn: dependsOn.get(task.id) ?? [],
        })),
      );
      const baselines = projectIds.length
        ? await tx.em.find(PrjBaselineRecord, { where: { workspaceId, projectId: In(projectIds), isCurrent: true } })
        : [];
      const baselineIds = baselines.map((row) => row.id);
      const baselineTasks = baselineIds.length
        ? await tx.em.find(PrjBaselineTaskRecord, { where: { baselineId: In(baselineIds) } })
        : [];
      const baselineByTask = new Map(baselineTasks.map((row) => [row.taskId, row]));
      const names = new Map(projects.map((row) => [row.id, row.name]));
      const today = new Date().toISOString().slice(0, 10);
      const timesheets = projectIds.length
        ? await tx.em.find(PeoTimesheetEntryRecord, { where: { workspaceId, projectId: In(projectIds) } })
        : [];
      const items = tasks.map((task) => {
        const baseline = baselineByTask.get(task.id);
        const pathRow = path.get(task.id);
        return {
          id: task.id,
          projectId: task.projectId,
          projectName: names.get(task.projectId) ?? '',
          name: task.name,
          startOn: task.startOn,
          dueOn: task.dueOn,
          milestone: task.milestone,
          completed: Boolean(task.completedAt),
          progress: this.taskProgress(task),
          critical: pathRow?.critical ?? false,
          slackDays: pathRow?.slackDays ?? 0,
          durationDays: pathRow?.durationDays ?? 1,
          baselineStartOn: baseline?.startOn ?? null,
          baselineDueOn: baseline?.dueOn ?? null,
          slipDays: slipDays(task.dueOn, baseline?.dueOn ?? null),
        };
      });
      return {
        baselines: baselines.map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          name: row.name,
          capturedAt: row.capturedAt,
        })),
        items,
        earned: this.earnedValue(projects, tasks, baselineByTask, timesheets, today),
        criticalCount: items.filter((row) => row.critical && !row.completed).length,
        slippedCount: items.filter((row) => row.slipDays > 0 && !row.completed).length,
      };
    });
  }

  captureBaseline(actor: Actor, workspaceId: string, projectId: string, name?: string) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const current = await tx.em.find(PrjBaselineRecord, { where: { projectId, isCurrent: true } });
      for (const row of current) {
        row.isCurrent = false;
        await tx.em.save(row);
      }
      const baseline = tx.em.create(PrjBaselineRecord, {
        id: randomUUID(),
        workspaceId,
        projectId,
        name: name?.trim() || `Baseline ${new Date().toISOString().slice(0, 10)}`,
        isCurrent: true,
        capturedBy: actor.userId,
        capturedAt: new Date(),
      });
      await tx.em.save(baseline);
      const tasks = await tx.em.find(ProjectTaskRecord, { where: { projectId, deletedAt: IsNull() } });
      for (const task of tasks) {
        await tx.em.save(
          tx.em.create(PrjBaselineTaskRecord, {
            id: randomUUID(),
            baselineId: baseline.id,
            taskId: task.id,
            name: task.name,
            startOn: task.startOn,
            dueOn: task.dueOn,
            estimateMinutes: task.estimateMinutes,
            progress: this.taskProgress(task),
          }),
        );
      }
      return { id: baseline.id, name: baseline.name, taskCount: tasks.length, capturedAt: baseline.capturedAt };
    });
  }

  setMilestone(actor: Actor, workspaceId: string, projectId: string, taskId: string, milestone: boolean) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      task.milestone = milestone;
      task.updatedAt = new Date();
      await tx.em.save(task);
      return { id: task.id, milestone: task.milestone };
    });
  }

  convertRaid(actor: Actor, workspaceId: string, raidId: string) {
    return this.orm.run(async (tx) => {
      const raid = await tx.em.findOne(PrjRaidItemRecord, { where: { id: raidId, workspaceId, deletedAt: IsNull() } });
      if (!raid) throw new NotFoundError('RAID item', raidId);
      await this.visibleProject(tx, actor, workspaceId, raid.projectId);
      if (raid.linkedTaskId) {
        const existing = await tx.em.findOne(ProjectTaskRecord, { where: { id: raid.linkedTaskId, deletedAt: IsNull() } });
        if (existing) return { taskId: existing.id, created: false };
      }
      const task = await this.createTask(tx, {
        projectId: raid.projectId,
        name: raid.title,
        description: raid.detail,
        assigneeId: raid.ownerUserId,
        dueOn: raid.dueOn,
        createdBy: actor.userId,
      });
      raid.linkedTaskId = task.id;
      raid.status = raid.status === 'open' ? 'mitigating' : raid.status;
      raid.updatedAt = new Date();
      await tx.em.save(raid);
      return { taskId: task.id, created: true };
    });
  }

  listChanges(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjChangeRequestRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const all = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({ ...this.changeView(row), projectName: names.get(row.projectId) ?? '' }));
      const status = query.status && query.status !== 'all' ? query.status : undefined;
      const filtered = status ? all.filter((row) => row.status === status) : all;
      return {
        ...pageItems(filtered, query),
        summary: {
          pending: all.filter((row) => row.status === 'pending').length,
          approved: all.filter((row) => row.status === 'approved').length,
          applied: all.filter((row) => row.status === 'applied').length,
          rejected: all.filter((row) => row.status === 'rejected').length,
        },
      };
    });
  }

  createChange(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      kind: PrjChangeRequestRecord['kind'];
      title: string;
      reason?: string | null;
      proposedStartOn?: string | null;
      proposedDueOn?: string | null;
      proposedBudget?: number | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjChangeRequestRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        kind: input.kind,
        title: input.title,
        reason: input.reason ?? null,
        proposedStartOn: input.proposedStartOn ?? null,
        proposedDueOn: input.proposedDueOn ?? null,
        proposedBudget: input.proposedBudget == null ? null : String(input.proposedBudget),
        status: 'pending',
        requestedBy: actor.userId,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        appliedAt: null,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return this.changeView(row);
    });
  }

  decideChange(
    actor: Actor,
    workspaceId: string,
    changeId: string,
    input: { status: 'approved' | 'rejected'; decisionNote?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      const row = await this.requireChange(tx, actor, workspaceId, changeId);
      if (row.status !== 'pending') throw new ConflictError('CHANGE_DECIDED', 'That change request is already decided');
      row.status = input.status;
      row.decidedBy = actor.userId;
      row.decidedAt = new Date();
      row.decisionNote = input.decisionNote ?? null;
      await tx.em.save(row);
      return this.changeView(row);
    });
  }

  applyChange(actor: Actor, workspaceId: string, changeId: string) {
    return this.orm.run(async (tx) => {
      const row = await this.requireChange(tx, actor, workspaceId, changeId);
      if (row.status !== 'approved') throw new ValidationError({ status: 'Approve the change before applying it' });
      const freeze = await activeFreeze(tx, workspaceId, row.projectId);
      if (freeze) {
        throw new ConflictError('CHANGE_FREEZE', `Change freeze "${freeze.name}" is active until ${freeze.endsOn}`);
      }
      const project = await tx.em.findOne(ProjectRecord, { where: { id: row.projectId } });
      if (!project) throw new NotFoundError('Project', row.projectId);
      if (row.proposedStartOn) project.startOn = row.proposedStartOn;
      if (row.proposedDueOn) project.dueOn = row.proposedDueOn;
      project.updatedAt = new Date();
      await tx.em.save(project);
      row.status = 'applied';
      row.appliedAt = new Date();
      await tx.em.save(row);
      return this.changeView(row);
    });
  }

  getCharter(actor: Actor, workspaceId: string, projectId: string) {
    return this.orm.read(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const row = await tx.em.findOne(PrjCharterRecord, { where: { projectId } });
      return this.charterView(projectId, row);
    });
  }

  saveCharter(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: {
      purpose?: string | null;
      inScope?: string | null;
      outOfScope?: string | null;
      success?: string | null;
      sponsorUserId?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      let row = await tx.em.findOne(PrjCharterRecord, { where: { projectId } });
      if (!row) {
        row = tx.em.create(PrjCharterRecord, {
          projectId,
          workspaceId,
          purpose: null,
          inScope: null,
          outOfScope: null,
          success: null,
          sponsorUserId: null,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        });
      }
      if (input.purpose !== undefined) row.purpose = input.purpose;
      if (input.inScope !== undefined) row.inScope = input.inScope;
      if (input.outOfScope !== undefined) row.outOfScope = input.outOfScope;
      if (input.success !== undefined) row.success = input.success;
      if (input.sponsorUserId !== undefined) row.sponsorUserId = input.sponsorUserId;
      row.updatedBy = actor.userId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.charterView(projectId, row);
    });
  }

  listRaci(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjRaciRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { workstream: 'ASC' },
      });
      const people = await this.peopleMap(
        tx,
        rows.map((row) => row.userId),
      );
      const names = await this.projectNameMap(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          workstream: row.workstream,
          userId: row.userId,
          name: people.get(row.userId) ?? '',
          role: row.role,
        }));
      return {
        people: await this.workspacePeople(tx, workspaceId),
        ...pageItems(items, query),
      };
    });
  }

  upsertRaci(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; workstream: string; userId: string; role: PrjRaciRecord['role'] },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const existing = await tx.em.findOne(PrjRaciRecord, {
        where: { projectId: input.projectId, workstream: input.workstream, userId: input.userId },
      });
      if (existing) {
        existing.role = input.role;
        await tx.em.save(existing);
        return existing;
      }
      const row = tx.em.create(PrjRaciRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        workstream: input.workstream,
        userId: input.userId,
        role: input.role,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  deleteRaci(actor: Actor, workspaceId: string, raciId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjRaciRecord, { where: { id: raciId, workspaceId } });
      if (!row) throw new NotFoundError('RACI row', raciId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      await tx.em.remove(row);
    });
  }

  listStakeholders(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjStakeholderRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({ ...row, projectName: names.get(row.projectId) ?? '' }));
      return pageItems(items, query);
    });
  }

  createStakeholder(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      name: string;
      userId?: string | null;
      influence?: PrjStakeholderRecord['influence'];
      interest?: PrjStakeholderRecord['interest'];
      notes?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjStakeholderRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        name: input.name,
        userId: input.userId ?? null,
        influence: input.influence ?? 'medium',
        interest: input.interest ?? 'medium',
        notes: input.notes ?? null,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  deleteStakeholder(actor: Actor, workspaceId: string, stakeholderId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjStakeholderRecord, { where: { id: stakeholderId, workspaceId } });
      if (!row) throw new NotFoundError('Stakeholder', stakeholderId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      await tx.em.remove(row);
    });
  }

  listMeetings(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const meetings = await tx.em.find(PrjMeetingRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { heldOn: 'DESC' },
      });
      const ids = meetings.map((row) => row.id);
      const actions = ids.length ? await tx.em.find(PrjMeetingActionRecord, { where: { meetingId: In(ids) } }) : [];
      const names = await this.projectNameMap(tx, workspaceId);
      const items = meetings
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          title: row.title,
          heldOn: row.heldOn,
          notes: row.notes,
          createdAt: row.createdAt,
          actions: actions
            .filter((action) => action.meetingId === row.id)
            .map((action) => ({
              id: action.id,
              title: action.title,
              ownerUserId: action.ownerUserId,
              dueOn: action.dueOn,
              taskId: action.taskId,
              status: action.status,
            })),
        }));
      const meetingActions = items.flatMap((meeting) => meeting.actions);
      return {
        ...pageItems(items, query),
        summary: {
          meetings: items.length,
          actions: meetingActions.length,
          openActions: meetingActions.filter((action) => !action.taskId).length,
          tasked: meetingActions.filter((action) => Boolean(action.taskId)).length,
        },
      };
    });
  }

  createMeeting(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; title: string; heldOn: string; notes?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjMeetingRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        title: input.title,
        heldOn: input.heldOn,
        notes: input.notes ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { ...row, actions: [] };
    });
  }

  addMeetingAction(
    actor: Actor,
    workspaceId: string,
    meetingId: string,
    input: { title: string; ownerUserId?: string | null; dueOn?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      const meeting = await this.requireMeeting(tx, actor, workspaceId, meetingId);
      const row = tx.em.create(PrjMeetingActionRecord, {
        id: randomUUID(),
        meetingId: meeting.id,
        title: input.title,
        ownerUserId: input.ownerUserId ?? actor.userId,
        dueOn: input.dueOn ?? null,
        taskId: null,
        status: 'open',
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  convertMeetingAction(actor: Actor, workspaceId: string, meetingId: string, actionId: string) {
    return this.orm.run(async (tx) => {
      const meeting = await this.requireMeeting(tx, actor, workspaceId, meetingId);
      const action = await tx.em.findOne(PrjMeetingActionRecord, { where: { id: actionId, meetingId } });
      if (!action) throw new NotFoundError('Meeting action', actionId);
      if (action.taskId) return { taskId: action.taskId, created: false };
      const task = await this.createTask(tx, {
        projectId: meeting.projectId,
        name: action.title,
        description: meeting.notes,
        assigneeId: action.ownerUserId,
        dueOn: action.dueOn,
        createdBy: actor.userId,
      });
      action.taskId = task.id;
      await tx.em.save(action);
      return { taskId: task.id, created: true };
    });
  }

  listLessons(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjLessonRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({ ...row, projectName: names.get(row.projectId) ?? '' }));
      return pageItems(items, query);
    });
  }

  createLesson(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; kind: PrjLessonRecord['kind']; title: string; detail?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjLessonRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        kind: input.kind,
        title: input.title,
        detail: input.detail ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  listGates(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjStageGateRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({ ...row, projectName: names.get(row.projectId) ?? '' }));
      return {
        ...pageItems(items, query),
        open: items.filter((row) => row.status === 'open').length,
      };
    });
  }

  createGate(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; name: string; dueOn?: string | null; evidence?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const row = tx.em.create(PrjStageGateRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        name: input.name,
        status: 'open',
        dueOn: input.dueOn ?? null,
        evidence: input.evidence ?? null,
        decidedBy: null,
        decidedAt: null,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  decideGate(
    actor: Actor,
    workspaceId: string,
    gateId: string,
    input: { status: 'passed' | 'failed'; evidence?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjStageGateRecord, { where: { id: gateId, workspaceId } });
      if (!row) throw new NotFoundError('Stage gate', gateId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      row.status = input.status;
      if (input.evidence !== undefined) row.evidence = input.evidence;
      row.decidedBy = actor.userId;
      row.decidedAt = new Date();
      await tx.em.save(row);
      if (input.status === 'failed') {
        await this.recordAlert(tx, {
          workspaceId,
          kind: 'gate_failed',
          dedupeKey: `gate:${row.id}`,
          title: `${row.name} failed`,
          body: row.evidence,
          projectId: row.projectId,
          taskId: null,
        });
      }
      return row;
    });
  }

  commandExtras(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const visible = [...(await this.visibleIds(tx, actor, workspaceId))];
      return this.commandBits(tx, workspaceId, visible);
    });
  }

  commandBits(tx: OrmTx, workspaceId: string, projectIds: string[]) {
    return Promise.all([
      projectIds.length
        ? tx.em.find(PrjChangeRequestRecord, { where: { workspaceId, projectId: In(projectIds), status: 'pending' } })
        : Promise.resolve([]),
      projectIds.length
        ? tx.em.find(PrjStageGateRecord, { where: { workspaceId, projectId: In(projectIds), status: 'open' } })
        : Promise.resolve([]),
      projectIds.length
        ? tx.em.find(PrjBaselineRecord, { where: { workspaceId, projectId: In(projectIds), isCurrent: true } })
        : Promise.resolve([]),
    ]).then(async ([changes, gates, baselines]) => {
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const baselineIds = baselines.map((row) => row.id);
      const baselineTasks = baselineIds.length
        ? await tx.em.find(PrjBaselineTaskRecord, { where: { baselineId: In(baselineIds) } })
        : [];
      const baselineByTask = new Map(baselineTasks.map((row) => [row.taskId, row]));
      const timesheets = projectIds.length
        ? await tx.em.find(PeoTimesheetEntryRecord, { where: { workspaceId, projectId: In(projectIds) } })
        : [];
      const projects = projectIds.length
        ? await tx.em.find(ProjectRecord, { where: { id: In(projectIds) } })
        : [];
      const earned = this.earnedValue(projects, tasks, baselineByTask, timesheets, new Date().toISOString().slice(0, 10));
      return {
        pendingChanges: changes.length,
        openGates: gates.length,
        slippedTasks: tasks.filter((task) => !task.completedAt && slipDays(task.dueOn, baselineByTask.get(task.id)?.dueOn ?? null) > 0)
          .length,
        earned,
      };
    });
  }

  runScheduledControl() {
    return this.orm.run(async (tx) => {
      const workspaces = await tx.em.find(WorkspaceRecord, { where: { deletedAt: IsNull() } });
      let alerts = 0;
      for (const workspace of workspaces) alerts += await this.tickWorkspace(tx, workspace.id);
      return { workspaces: workspaces.length, alerts };
    });
  }

  private async tickWorkspace(tx: OrmTx, workspaceId: string) {
    const rules = await tx.em.findOne(PrjWorkRuleRecord, { where: { workspaceId } });
    const staleUpdates = rules?.staleUpdates ?? true;
    const escalateRaid = rules?.escalateRaid ?? true;
    const staleDays = rules?.staleDays ?? 7;
    const today = new Date().toISOString().slice(0, 10);
    const cutoff = new Date(Date.now() - staleDays * 86_400_000);
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    let created = 0;

    if (staleUpdates) {
      const updates = await tx.em.find(PrjStatusUpdateRecord, { where: { workspaceId }, order: { createdAt: 'DESC' } });
      const latest = new Map<string, Date>();
      for (const update of updates) {
        if (!latest.has(update.projectId)) latest.set(update.projectId, update.createdAt);
      }
      for (const project of projects) {
        const last = latest.get(project.id);
        if (last && last >= cutoff) continue;
        if (!last && project.createdAt >= cutoff) continue;
        if (
          await this.recordAlert(tx, {
            workspaceId,
            kind: 'stale_update',
            dedupeKey: `stale:${project.id}:${today}`,
            title: `${project.name} has no fresh status update`,
            body: last ? `Last update was ${last.toISOString().slice(0, 10)}.` : 'No status update has been posted yet.',
            projectId: project.id,
            taskId: null,
          })
        ) {
          created += 1;
        }
      }
    }

    if (escalateRaid) {
      const raid = await tx.em.find(PrjRaidItemRecord, { where: { workspaceId, deletedAt: IsNull() } });
      for (const item of raid.filter(
        (row) => row.status !== 'closed' && (row.severity === 'high' || row.severity === 'critical') && !row.linkedTaskId,
      )) {
        if (
          await this.recordAlert(tx, {
            workspaceId,
            kind: 'raid_escalate',
            dedupeKey: `raid:${item.id}`,
            title: `${item.title} needs an owner task`,
            body: `${item.kind} is ${item.severity} and is not linked to work yet.`,
            projectId: item.projectId,
            taskId: null,
          })
        ) {
          created += 1;
        }
      }
    }

    const baselines = await tx.em.find(PrjBaselineRecord, { where: { workspaceId, isCurrent: true } });
    for (const baseline of baselines) {
      const snaps = await tx.em.find(PrjBaselineTaskRecord, { where: { baselineId: baseline.id } });
      const tasks = await tx.em.find(ProjectTaskRecord, { where: { projectId: baseline.projectId, deletedAt: IsNull() } });
      const byId = new Map(tasks.map((task) => [task.id, task]));
      const slipped = snaps.filter((snap) => {
        const task = byId.get(snap.taskId);
        return task && !task.completedAt && slipDays(task.dueOn, snap.dueOn) >= 3;
      });
      if (slipped.length === 0) continue;
      if (
        await this.recordAlert(tx, {
          workspaceId,
          kind: 'baseline_slip',
          dedupeKey: `baseline:${baseline.id}:${today}`,
          title: `${slipped.length} tasks slipped the baseline`,
          body: slipped
            .slice(0, 3)
            .map((row) => row.name)
            .join(', '),
          projectId: baseline.projectId,
          taskId: slipped[0]?.taskId ?? null,
        })
      ) {
        created += 1;
      }
    }

    const pending = await tx.em.find(PrjChangeRequestRecord, { where: { workspaceId, status: 'pending' } });
    for (const change of pending.filter((row) => row.createdAt < cutoff)) {
      if (
        await this.recordAlert(tx, {
          workspaceId,
          kind: 'change_pending',
          dedupeKey: `change:${change.id}`,
          title: `${change.title} is waiting on a decision`,
          body: `Requested ${change.createdAt.toISOString().slice(0, 10)}.`,
          projectId: change.projectId,
          taskId: null,
        })
      ) {
        created += 1;
      }
    }

    return created;
  }

  private earnedValue(
    projects: ProjectRecord[],
    tasks: ProjectTaskRecord[],
    baselineByTask: Map<string, PrjBaselineTaskRecord>,
    timesheets: PeoTimesheetEntryRecord[],
    today: string,
  ) {
    let bac = 0;
    let ev = 0;
    let pv = 0;
    for (const task of tasks) {
      const budget = task.estimateMinutes && task.estimateMinutes > 0 ? task.estimateMinutes : 480;
      const baseline = baselineByTask.get(task.id);
      bac += budget;
      ev += budget * (this.taskProgress(task) / 100);
      pv += budget * (plannedPercent(today, baseline?.startOn ?? task.startOn, baseline?.dueOn ?? task.dueOn) / 100);
    }
    const projectIds = new Set(projects.map((row) => row.id));
    const ac = timesheets.filter((row) => row.projectId && projectIds.has(row.projectId)).reduce((sum, row) => sum + row.minutes, 0);
    const bacHours = bac / 60;
    const evHours = ev / 60;
    const pvHours = pv / 60;
    const acHours = ac / 60;
    const spi = pvHours > 0 ? Number((evHours / pvHours).toFixed(2)) : null;
    const cpi = acHours >= 1 ? Number((evHours / acHours).toFixed(2)) : null;
    return {
      bac: Math.round(bacHours),
      ev: Math.round(evHours),
      pv: Math.round(pvHours),
      ac: Math.round(acHours),
      spi,
      cpi,
    };
  }

  private taskProgress(task: ProjectTaskRecord) {
    if (task.completedAt) return 100;
    if (task.startedAt) return 50;
    return 0;
  }

  private dependsOnMap(tasks: ProjectTaskRecord[], links: PrjTaskLinkRecord[]) {
    const map = new Map<string, string[]>();
    for (const task of tasks) map.set(task.id, []);
    for (const link of links) {
      if (link.kind === 'blocks') map.get(link.toTaskId)?.push(link.fromTaskId);
      if (link.kind === 'blocked_by') map.get(link.fromTaskId)?.push(link.toTaskId);
    }
    return map;
  }

  private async createTask(
    tx: OrmTx,
    input: {
      projectId: string;
      name: string;
      description: string | null;
      assigneeId: string | null;
      dueOn: string | null;
      createdBy: string;
    },
  ) {
    const defaults = await this.defaultOptions(tx);
    const now = new Date();
    const task = tx.em.create(ProjectTaskRecord, {
      id: randomUUID(),
      projectId: input.projectId,
      parentId: null,
      name: input.name,
      description: input.description,
      taskTypeId: defaults.taskTypeId,
      statusId: defaults.statusId,
      priorityId: defaults.priorityId,
      assigneeId: input.assigneeId,
      assignedBy: input.assigneeId ? input.createdBy : null,
      startOn: null,
      dueOn: input.dueOn,
      promiseOn: input.dueOn,
      milestone: false,
      startedAt: null,
      completedAt: null,
      estimateMinutes: null,
      blockedReason: null,
      position: 0,
      sprintId: null,
      storyPoints: null,
      customFields: {},
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
    await tx.em.save(task);
    return task;
  }

  private async defaultOptions(tx: OrmTx) {
    const options = await tx.em.find(CfgOptionRecord, { where: { deletedAt: IsNull() } });
    const pick = (kind: string, code: string) =>
      options.find((row) => row.kind === kind && row.code === code && row.organizationId === null)?.id ??
      options.find((row) => row.kind === kind && row.code === code)?.id;
    const taskTypeId = pick('task_type', 'task');
    const statusId = pick('status', 'planned');
    const priorityId = pick('priority', 'medium');
    if (!taskTypeId || !statusId || !priorityId) throw new ValidationError({ options: 'Default task options are missing' });
    return { taskTypeId, statusId, priorityId };
  }

  private changeView(row: PrjChangeRequestRecord) {
    return {
      id: row.id,
      projectId: row.projectId,
      kind: row.kind,
      title: row.title,
      reason: row.reason,
      proposedStartOn: row.proposedStartOn,
      proposedDueOn: row.proposedDueOn,
      proposedBudget: row.proposedBudget,
      status: row.status,
      decisionNote: row.decisionNote,
      createdAt: row.createdAt,
    };
  }

  private charterView(projectId: string, row: PrjCharterRecord | null) {
    return {
      projectId,
      purpose: row?.purpose ?? null,
      inScope: row?.inScope ?? null,
      outOfScope: row?.outOfScope ?? null,
      success: row?.success ?? null,
      sponsorUserId: row?.sponsorUserId ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  private async requireChange(tx: OrmTx, actor: Actor, workspaceId: string, changeId: string) {
    const row = await tx.em.findOne(PrjChangeRequestRecord, { where: { id: changeId, workspaceId } });
    if (!row) throw new NotFoundError('Change request', changeId);
    await this.visibleProject(tx, actor, workspaceId, row.projectId);
    return row;
  }

  private async requireMeeting(tx: OrmTx, actor: Actor, workspaceId: string, meetingId: string) {
    const row = await tx.em.findOne(PrjMeetingRecord, { where: { id: meetingId, workspaceId } });
    if (!row) throw new NotFoundError('Meeting', meetingId);
    await this.visibleProject(tx, actor, workspaceId, row.projectId);
    return row;
  }

  private async requireTask(tx: OrmTx, actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    await this.visibleProject(tx, actor, workspaceId, projectId);
    const task = await tx.em.findOne(ProjectTaskRecord, { where: { id: taskId, projectId, deletedAt: IsNull() } });
    if (!task) throw new NotFoundError('Task', taskId);
    return task;
  }

  private async workspacePeople(tx: OrmTx, workspaceId: string) {
    const members = await tx.em.find(MemberRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const ids = members.map((row) => row.userId);
    const users = ids.length ? await tx.em.find(UserRecord, { where: { id: In(ids), deletedAt: IsNull() } }) : [];
    return users.map((user) => ({ id: user.id, name: `${user.firstName} ${user.lastName}`.trim() || user.email }));
  }

  private async peopleMap(tx: OrmTx, ids: string[]) {
    const unique = [...new Set(ids)];
    const users = unique.length ? await tx.em.find(UserRecord, { where: { id: In(unique) } }) : [];
    return new Map(users.map((user) => [user.id, `${user.firstName} ${user.lastName}`.trim() || user.email]));
  }

  private async recordAlert(
    tx: OrmTx,
    input: {
      workspaceId: string;
      kind: PrjWorkAlertRecord['kind'];
      dedupeKey: string;
      title: string;
      body: string | null;
      projectId: string | null;
      taskId: string | null;
    },
  ) {
    const existing = await tx.em.findOne(PrjWorkAlertRecord, {
      where: { workspaceId: input.workspaceId, dedupeKey: input.dedupeKey },
    });
    if (existing) return false;
    await tx.em.save(tx.em.create(PrjWorkAlertRecord, { id: randomUUID(), ...input, createdAt: new Date() }));
    return true;
  }

  private async projectNameMap(tx: OrmTx, workspaceId: string) {
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    return new Map(projects.map((row) => [row.id, row.name]));
  }

  private async visibleIds(tx: OrmTx, actor: Actor, workspaceId: string) {
    const access = await this.projects.workspaceAccess(tx.sql, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || access.memberRole === 'admin';
    if (privileged) {
      const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
      return new Set(projects.map((row) => row.id));
    }
    return new Set(await this.projects.visibleProjectIds(tx.sql, workspaceId, actor.userId));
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
}
