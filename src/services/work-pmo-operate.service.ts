import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { PrjTaskAssigneeRecord, PrjTaskWatcherRecord } from '../persistence/work-capability.records.js';
import {
  PrjBenefitRecord,
  PrjCloseoutRecord,
  PrjCrossDepRecord,
  PrjHolidayRecord,
  PrjTaskScoreRecord,
  PrjWatchlistRecord,
} from '../persistence/work-pmo-operate.records.js';
import { PrjGoalRecord } from '../persistence/work-planning.records.js';
import {
  PrjChangeRequestRecord,
  PrjLessonRecord,
  PrjStageGateRecord,
} from '../persistence/work-pmo-control.records.js';
import { PrjRaidItemRecord, PrjStatusUpdateRecord } from '../persistence/work-pmo.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { pageItems, type WorkListQuery } from './work-page.js';

export class WorkPmoOperateService {
  private readonly projects = new ProjectRepository();

  constructor(private readonly orm: OrmUnitOfWork) {}

  myWork(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter((row) =>
        visible.has(row.id),
      );
      const names = new Map(projects.map((row) => [row.id, row.name]));
      const projectIds = projects.map((row) => row.id);
      const assigned = await tx.em.find(PrjTaskAssigneeRecord, { where: { userId: actor.userId } });
      const assignedIds = new Set(assigned.map((row) => row.taskId));
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const mine = tasks.filter(
        (task) => task.completedAt === null && (task.assigneeId === actor.userId || assignedIds.has(task.id)),
      );
      const watching = await tx.em.find(PrjTaskWatcherRecord, { where: { userId: actor.userId } });
      const watchIds = new Set(watching.map((row) => row.taskId));
      const watched = tasks.filter((task) => watchIds.has(task.id) && task.completedAt === null);
      const today = new Date().toISOString().slice(0, 10);
      const starred = await tx.em.find(PrjWatchlistRecord, {
        where: { workspaceId, userId: actor.userId },
        order: { createdAt: 'DESC' },
      });
      const changes = projectIds.length
        ? await tx.em.find(PrjChangeRequestRecord, { where: { workspaceId, status: 'pending', projectId: In(projectIds) } })
        : [];
      const gates = projectIds.length
        ? await tx.em.find(PrjStageGateRecord, { where: { workspaceId, status: 'open', projectId: In(projectIds) } })
        : [];
      return {
        assigned: mine.map((task) => this.taskCard(task, names)),
        overdue: mine.filter((task) => task.dueOn && task.dueOn < today).map((task) => this.taskCard(task, names)),
        watching: watched.map((task) => this.taskCard(task, names)),
        starred: starred.map((row) => ({
          id: row.id,
          kind: row.kind,
          targetId: row.targetId,
          name:
            row.kind === 'project'
              ? (names.get(row.targetId) ?? 'Project')
              : (tasks.find((task) => task.id === row.targetId)?.name ?? 'Task'),
          projectId: row.kind === 'project' ? row.targetId : (tasks.find((task) => task.id === row.targetId)?.projectId ?? null),
        })),
        approvals: [
          ...changes.map((row) => ({
            id: row.id,
            kind: 'change' as const,
            title: row.title,
            projectId: row.projectId,
            projectName: names.get(row.projectId) ?? '',
          })),
          ...gates.map((row) => ({
            id: row.id,
            kind: 'gate' as const,
            title: row.name,
            projectId: row.projectId,
            projectName: names.get(row.projectId) ?? '',
          })),
        ],
      };
    });
  }

  approvals(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.myWork(actor, workspaceId).then((data) => {
      const items = data.approvals;
      return {
        ...pageItems(items, query),
        summary: {
          waiting: items.length,
          changes: items.filter((item) => item.kind === 'change').length,
          gates: items.filter((item) => item.kind === 'gate').length,
          projects: new Set(items.map((item) => item.projectId)).size,
        },
      };
    });
  }

  riskMatrix(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const items = await tx.em.find(PrjRaidItemRecord, {
        where: { workspaceId, deletedAt: IsNull(), ...(projectId ? { projectId } : {}) },
        order: { updatedAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const open = items.filter((row) => visible.has(row.projectId) && row.status !== 'closed' && (row.kind === 'risk' || row.kind === 'issue'));
      const cells: { probability: number; impact: number; count: number }[] = [];
      for (let probability = 1; probability <= 5; probability += 1) {
        for (let impact = 1; impact <= 5; impact += 1) {
          cells.push({
            probability,
            impact,
            count: open.filter((row) => row.probability === probability && row.impact === impact).length,
          });
        }
      }
      const openItems = open.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        projectName: names.get(row.projectId) ?? '',
        title: row.title,
        kind: row.kind,
        probability: row.probability,
        impact: row.impact,
        score: row.probability * row.impact,
        residualScore:
          row.residualProbability && row.residualImpact ? row.residualProbability * row.residualImpact : null,
        responseStrategy: row.responseStrategy,
        severity: row.severity,
        dueOn: row.dueOn,
        linkedTaskId: row.linkedTaskId,
        linkedDealId: row.linkedDealId,
      }));
      const filtered = openItems.filter((row) => {
        if (query.probability && row.probability !== query.probability) return false;
        if (query.impact && row.impact !== query.impact) return false;
        return true;
      });
      return {
        cells,
        ...pageItems(filtered, query),
        summary: {
          open: openItems.length,
          hot: openItems.filter((row) => row.score >= 12).length,
          critical: openItems.filter((row) => row.severity === 'critical').length,
          residual: openItems.filter((row) => row.residualScore != null).length,
        },
      };
    });
  }

  listBenefits(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjBenefitRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { updatedAt: 'DESC' },
      });
      const names = await this.projectNameMap(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({ ...this.benefitView(row), projectName: names.get(row.projectId) ?? '' }));
      return {
        ...pageItems(items, query),
        summary: {
          benefits: items.length,
          tracking: items.filter((row) => row.status === 'tracking').length,
          realized: items.filter((row) => row.status === 'realized').length,
          missed: items.filter((row) => row.status === 'missed').length,
        },
      };
    });
  }

  createBenefit(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      name: string;
      metric: string;
      unit?: string | null;
      baseline?: number | null;
      target?: number | null;
      actual?: number | null;
      status?: PrjBenefitRecord['status'];
      dueOn?: string | null;
      goalId?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      if (input.goalId) {
        const goal = await tx.em.findOne(PrjGoalRecord, { where: { id: input.goalId, workspaceId, deletedAt: IsNull() } });
        if (!goal) throw new NotFoundError('Goal', input.goalId);
      }
      const now = new Date();
      const row = tx.em.create(PrjBenefitRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        goalId: input.goalId ?? null,
        name: input.name,
        metric: input.metric,
        unit: input.unit ?? null,
        baseline: num(input.baseline),
        target: num(input.target),
        actual: num(input.actual),
        status: input.status ?? 'planned',
        dueOn: input.dueOn ?? null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(row);
      return this.benefitView(row);
    });
  }

  deleteBenefit(actor: Actor, workspaceId: string, benefitId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjBenefitRecord, { where: { id: benefitId, workspaceId } });
      if (!row) throw new NotFoundError('Benefit', benefitId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      await tx.em.remove(row);
    });
  }

  updateBenefit(
    actor: Actor,
    workspaceId: string,
    benefitId: string,
    input: Partial<{
      actual: number | null;
      target: number | null;
      status: PrjBenefitRecord['status'];
      dueOn: string | null;
      goalId: string | null;
    }>,
  ) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjBenefitRecord, { where: { id: benefitId, workspaceId } });
      if (!row) throw new NotFoundError('Benefit', benefitId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (input.goalId) {
        const goal = await tx.em.findOne(PrjGoalRecord, { where: { id: input.goalId, workspaceId, deletedAt: IsNull() } });
        if (!goal) throw new NotFoundError('Goal', input.goalId);
      }
      if (input.actual !== undefined) row.actual = num(input.actual);
      if (input.target !== undefined) row.target = num(input.target);
      if (input.status !== undefined) row.status = input.status;
      if (input.dueOn !== undefined) row.dueOn = input.dueOn;
      if (input.goalId !== undefined) row.goalId = input.goalId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.benefitView(row);
    });
  }

  getCloseout(actor: Actor, workspaceId: string, projectId: string) {
    return this.orm.read(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      return this.closeoutView(tx, workspaceId, projectId);
    });
  }

  saveCloseout(actor: Actor, workspaceId: string, projectId: string, input: { handover?: string | null; close?: boolean }) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const view = await this.closeoutView(tx, workspaceId, projectId);
      let row = await tx.em.findOne(PrjCloseoutRecord, { where: { projectId } });
      if (!row) {
        row = tx.em.create(PrjCloseoutRecord, {
          projectId,
          workspaceId,
          status: 'open',
          handover: null,
          closedBy: null,
          closedAt: null,
          updatedAt: new Date(),
        });
      }
      if (input.handover !== undefined) row.handover = input.handover;
      const ready = view.checklist.every((item) => item.done) && Boolean((input.handover ?? row.handover)?.trim());
      if (input.close) {
        if (!ready) throw new ValidationError({ closeout: 'Finish the checklist and write the handover before closing' });
        row.status = 'closed';
        row.closedBy = actor.userId;
        row.closedAt = new Date();
      } else {
        row.status = ready ? 'ready' : 'open';
      }
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.closeoutView(tx, workspaceId, projectId);
    });
  }

  toggleWatch(actor: Actor, workspaceId: string, input: { kind: 'project' | 'task'; targetId: string }) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (input.kind === 'project') await this.visibleProject(tx, actor, workspaceId, input.targetId);
      const existing = await tx.em.findOne(PrjWatchlistRecord, {
        where: { workspaceId, userId: actor.userId, kind: input.kind, targetId: input.targetId },
      });
      if (existing) {
        await tx.em.remove(existing);
        return { watching: false };
      }
      await tx.em.save(
        tx.em.create(PrjWatchlistRecord, {
          id: randomUUID(),
          workspaceId,
          userId: actor.userId,
          kind: input.kind,
          targetId: input.targetId,
          createdAt: new Date(),
        }),
      );
      return { watching: true };
    });
  }

  listScores(actor: Actor, workspaceId: string, projectId?: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const scores = await tx.em.find(PrjTaskScoreRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
      });
      const taskIds = scores.map((row) => row.taskId);
      const tasks = taskIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { id: In(taskIds), deletedAt: IsNull() } })
        : [];
      const names = await this.projectNameMap(tx, workspaceId);
      const byTask = new Map(tasks.map((task) => [task.id, task]));
      return {
        items: scores
          .filter((row) => visible.has(row.projectId) && byTask.has(row.taskId))
          .map((row) => {
            const task = byTask.get(row.taskId)!;
            const wsjf = Number(((row.businessValue + row.timeCriticality + row.riskReduction) / row.jobSize).toFixed(2));
            return {
              taskId: row.taskId,
              projectId: row.projectId,
              projectName: names.get(row.projectId) ?? '',
              name: task.name,
              businessValue: row.businessValue,
              timeCriticality: row.timeCriticality,
              riskReduction: row.riskReduction,
              jobSize: row.jobSize,
              wsjf,
            };
          })
          .sort((a, b) => b.wsjf - a.wsjf),
      };
    });
  }

  saveScore(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      taskId: string;
      businessValue: number;
      timeCriticality: number;
      riskReduction: number;
      jobSize: number;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const task = await tx.em.findOne(ProjectTaskRecord, {
        where: { id: input.taskId, projectId: input.projectId, deletedAt: IsNull() },
      });
      if (!task) throw new NotFoundError('Task', input.taskId);
      let row = await tx.em.findOne(PrjTaskScoreRecord, { where: { taskId: input.taskId } });
      if (!row) {
        row = tx.em.create(PrjTaskScoreRecord, {
          taskId: input.taskId,
          workspaceId,
          projectId: input.projectId,
          businessValue: input.businessValue,
          timeCriticality: input.timeCriticality,
          riskReduction: input.riskReduction,
          jobSize: input.jobSize,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        });
      } else {
        row.businessValue = input.businessValue;
        row.timeCriticality = input.timeCriticality;
        row.riskReduction = input.riskReduction;
        row.jobSize = input.jobSize;
        row.updatedBy = actor.userId;
        row.updatedAt = new Date();
      }
      await tx.em.save(row);
      return {
        taskId: row.taskId,
        wsjf: Number(((row.businessValue + row.timeCriticality + row.riskReduction) / row.jobSize).toFixed(2)),
      };
    });
  }

  listDeps(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rows = await tx.em.find(PrjCrossDepRecord, { where: { workspaceId }, order: { createdAt: 'DESC' } });
      const names = await this.projectNameMap(tx, workspaceId);
      return {
        items: rows
          .filter((row) => visible.has(row.fromProjectId) || visible.has(row.toProjectId))
          .map((row) => ({
            id: row.id,
            fromProjectId: row.fromProjectId,
            toProjectId: row.toProjectId,
            fromProjectName: names.get(row.fromProjectId) ?? '',
            toProjectName: names.get(row.toProjectId) ?? '',
            note: row.note,
            status: row.status,
          })),
      };
    });
  }

  createDep(
    actor: Actor,
    workspaceId: string,
    input: { fromProjectId: string; toProjectId: string; note?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.fromProjectId);
      await this.visibleProject(tx, actor, workspaceId, input.toProjectId);
      if (input.fromProjectId === input.toProjectId) {
        throw new ValidationError({ toProjectId: 'Pick a different project' });
      }
      const row = tx.em.create(PrjCrossDepRecord, {
        id: randomUUID(),
        workspaceId,
        fromProjectId: input.fromProjectId,
        toProjectId: input.toProjectId,
        fromTaskId: null,
        toTaskId: null,
        note: input.note ?? null,
        status: 'open',
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  clearDep(actor: Actor, workspaceId: string, depId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjCrossDepRecord, { where: { id: depId, workspaceId } });
      if (!row) throw new NotFoundError('Dependency', depId);
      await this.visibleProject(tx, actor, workspaceId, row.fromProjectId);
      row.status = 'cleared';
      await tx.em.save(row);
      return row;
    });
  }

  listHolidays(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjHolidayRecord, { where: { workspaceId }, order: { holidayOn: 'ASC' } });
      return { items };
    });
  }

  deleteHoliday(actor: Actor, workspaceId: string, holidayId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjHolidayRecord, { where: { id: holidayId, workspaceId } });
      if (!row) throw new NotFoundError('Holiday', holidayId);
      await tx.em.remove(row);
    });
  }

  createHoliday(actor: Actor, workspaceId: string, input: { name: string; holidayOn: string }) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const existing = await tx.em.findOne(PrjHolidayRecord, {
        where: { workspaceId, holidayOn: input.holidayOn },
      });
      if (existing) throw new ConflictError('HOLIDAY_EXISTS', 'That date is already a company holiday');
      const row = tx.em.create(PrjHolidayRecord, {
        id: randomUUID(),
        workspaceId,
        name: input.name,
        holidayOn: input.holidayOn,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  digest(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter((row) =>
        visible.has(row.id),
      );
      const projectIds = projects.map((row) => row.id);
      const updates = projectIds.length
        ? await tx.em.find(PrjStatusUpdateRecord, { where: { workspaceId, projectId: In(projectIds) }, order: { createdAt: 'DESC' } })
        : [];
      const latest = new Map<string, PrjStatusUpdateRecord>();
      for (const update of updates) if (!latest.has(update.projectId)) latest.set(update.projectId, update);
      const raid = projectIds.length
        ? await tx.em.find(PrjRaidItemRecord, { where: { workspaceId, deletedAt: IsNull(), projectId: In(projectIds) } })
        : [];
      const benefits = projectIds.length
        ? await tx.em.find(PrjBenefitRecord, { where: { workspaceId, projectId: In(projectIds) } })
        : [];
      const changes = projectIds.length
        ? await tx.em.find(PrjChangeRequestRecord, { where: { workspaceId, status: 'pending', projectId: In(projectIds) } })
        : [];
      const deps = await tx.em.find(PrjCrossDepRecord, { where: { workspaceId, status: 'open' } });
      const holidays = await tx.em.find(PrjHolidayRecord, { where: { workspaceId }, order: { holidayOn: 'ASC' } });
      const scoreRows = await tx.em.find(PrjTaskScoreRecord, { where: { workspaceId } });
      const scoreTasks = scoreRows.length
        ? await tx.em.find(ProjectTaskRecord, { where: { id: In(scoreRows.map((row) => row.taskId)), deletedAt: IsNull() } })
        : [];
      const scoreTaskMap = new Map(scoreTasks.map((task) => [task.id, task]));
      const names = await this.projectNameMap(tx, workspaceId);
      const topScores = scoreRows
        .filter((row) => visible.has(row.projectId) && scoreTaskMap.has(row.taskId))
        .map((row) => ({
          taskId: row.taskId,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          name: scoreTaskMap.get(row.taskId)!.name,
          wsjf: Number(((row.businessValue + row.timeCriticality + row.riskReduction) / row.jobSize).toFixed(2)),
        }))
        .sort((a, b) => b.wsjf - a.wsjf)
        .slice(0, 5);
      const today = new Date().toISOString().slice(0, 10);
      return {
        generatedOn: today,
        projects: projects.map((project) => ({
          id: project.id,
          name: project.name,
          health: latest.get(project.id)?.health ?? 'unknown',
          summary: latest.get(project.id)?.summary ?? 'No status update yet.',
        })),
        hotRisks: raid
          .filter((row) => row.status !== 'closed' && row.probability * row.impact >= 12)
          .slice(0, 8)
          .map((row) => ({
            title: row.title,
            score: row.probability * row.impact,
            projectId: row.projectId,
            projectName: names.get(row.projectId) ?? '',
            linkedTaskId: row.linkedTaskId,
          })),
        benefits: benefits.slice(0, 8).map((row) => ({ ...this.benefitView(row), projectName: names.get(row.projectId) ?? '' })),
        pendingChanges: changes.length,
        openDeps: deps.filter((row) => visible.has(row.fromProjectId) || visible.has(row.toProjectId)).length,
        nextHoliday: holidays.find((row) => row.holidayOn >= today) ?? null,
        topScores,
      };
    });
  }

  async holidayOn(tx: OrmTx, workspaceId: string, iso: string | null) {
    if (!iso) return null;
    return tx.em.findOne(PrjHolidayRecord, { where: { workspaceId, holidayOn: iso } });
  }

  private async closeoutView(tx: OrmTx, workspaceId: string, projectId: string) {
    const row = await tx.em.findOne(PrjCloseoutRecord, { where: { projectId } });
    const [raid, updates, lessons, benefits, changes, gates] = await Promise.all([
      tx.em.find(PrjRaidItemRecord, { where: { projectId, deletedAt: IsNull() } }),
      tx.em.find(PrjStatusUpdateRecord, { where: { projectId }, take: 1 }),
      tx.em.find(PrjLessonRecord, { where: { projectId } }),
      tx.em.find(PrjBenefitRecord, { where: { projectId } }),
      tx.em.find(PrjChangeRequestRecord, { where: { projectId } }),
      tx.em.find(PrjStageGateRecord, { where: { projectId } }),
    ]);
    const checklist = [
      { key: 'raid', label: 'Open RAID is closed or accepted', done: raid.every((item) => item.status === 'closed') },
      { key: 'update', label: 'A final status update is posted', done: updates.length > 0 },
      { key: 'lessons', label: 'Lessons learned are captured', done: lessons.length > 0 },
      { key: 'benefits', label: 'Benefits are recorded', done: benefits.length > 0 },
      { key: 'changes', label: 'Change requests are decided', done: changes.every((item) => item.status !== 'pending') },
      { key: 'gates', label: 'Stage gates are decided', done: gates.every((item) => item.status !== 'open') },
      { key: 'handover', label: 'Handover notes are written', done: Boolean(row?.handover?.trim()) },
    ];
    return {
      projectId,
      status: row?.status ?? 'open',
      handover: row?.handover ?? null,
      closedAt: row?.closedAt ?? null,
      checklist,
      ready: checklist.every((item) => item.done),
    };
  }

  private taskCard(task: ProjectTaskRecord, names: Map<string, string>) {
    return {
      id: task.id,
      projectId: task.projectId,
      projectName: names.get(task.projectId) ?? '',
      name: task.name,
      dueOn: task.dueOn,
      promiseOn: task.promiseOn,
    };
  }

  private benefitView(row: PrjBenefitRecord) {
    return {
      id: row.id,
      projectId: row.projectId,
      goalId: row.goalId,
      name: row.name,
      metric: row.metric,
      unit: row.unit,
      baseline: row.baseline == null ? null : Number(row.baseline),
      target: row.target == null ? null : Number(row.target),
      actual: row.actual == null ? null : Number(row.actual),
      status: row.status,
      dueOn: row.dueOn,
    };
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

function num(value: number | null | undefined) {
  return value == null ? null : String(value);
}

export function severityFromScore(probability: number, impact: number): 'low' | 'medium' | 'high' | 'critical' {
  const score = probability * impact;
  if (score >= 17) return 'critical';
  if (score >= 10) return 'high';
  if (score >= 5) return 'medium';
  return 'low';
}
