import { randomBytes, randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import { CrmInvoiceRecord } from '../persistence/crm-invoice.record.js';
import { PeoEmployeeRecord } from '../persistence/peo-employee.record.js';
import { ProjectMemberRecord } from '../persistence/project-member.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import {
  CrmDealRecord,
  PeoTimesheetEntryRecord,
  PeoTimesheetRecord,
  PrjGoalProjectRecord,
  PrjGoalRecord,
  PrjPortfolioProjectRecord,
  PrjPortfolioRecord,
  PrjProjectPortalRecord,
  PrjTaskAttachmentRecord,
  PrjTaskTimerRecord,
  StorageFileRecord,
} from '../persistence/work-planning.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { weekStartOf } from './people/time/time-clock.js';
import type { Actor } from '../types/actor.js';
import type { WorkPmoService } from './work-pmo.service.js';
import { pageItems, type WorkListQuery } from './work-page.js';

export class WorkPlanningService {
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly pmo: WorkPmoService,
  ) { }

  listGoals(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const goals = await tx.em.find(PrjGoalRecord, {
        where: { workspaceId, deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      const links = goals.length
        ? await tx.em.find(PrjGoalProjectRecord, { where: { goalId: In(goals.map((goal) => goal.id)) } })
        : [];
      const projects = await this.projectNames(tx, workspaceId);
      return pageItems(
        goals.map((goal) => this.goalView(goal, links, projects)),
        query,
      );
    });
  }

  createGoal(
    actor: Actor,
    workspaceId: string,
    input: {
      name: string;
      description?: string | null;
      status?: PrjGoalRecord['status'];
      targetOn?: string | null;
      ownerUserId?: string | null;
      projectIds?: string[];
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = tx.em.create(PrjGoalRecord, {
        id: randomUUID(),
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        status: input.status ?? 'active',
        targetOn: input.targetOn ?? null,
        ownerUserId: input.ownerUserId ?? actor.userId,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      await this.replaceGoalProjects(tx, actor, workspaceId, row.id, input.projectIds ?? []);
      return this.readGoal(tx, workspaceId, row.id);
    });
  }

  updateGoal(
    actor: Actor,
    workspaceId: string,
    goalId: string,
    input: {
      name?: string;
      description?: string | null;
      status?: PrjGoalRecord['status'];
      targetOn?: string | null;
      ownerUserId?: string | null;
      projectIds?: string[];
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjGoalRecord, { where: { id: goalId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Goal', goalId);
      if (input.name !== undefined) row.name = input.name;
      if (input.description !== undefined) row.description = input.description;
      if (input.status !== undefined) row.status = input.status;
      if (input.targetOn !== undefined) row.targetOn = input.targetOn;
      if (input.ownerUserId !== undefined) row.ownerUserId = input.ownerUserId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      if (input.projectIds) await this.replaceGoalProjects(tx, actor, workspaceId, goalId, input.projectIds);
      return this.readGoal(tx, workspaceId, goalId);
    });
  }

  listPortfolios(actor: Actor, workspaceId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const portfolios = await tx.em.find(PrjPortfolioRecord, {
        where: { workspaceId, deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      const links = portfolios.length
        ? await tx.em.find(PrjPortfolioProjectRecord, {
          where: { portfolioId: In(portfolios.map((row) => row.id)) },
        })
        : [];
      const projects = await this.projectNames(tx, workspaceId);
      return pageItems(
        portfolios.map((portfolio) => this.portfolioView(portfolio, links, projects)),
        query,
      );
    });
  }

  createPortfolio(
    actor: Actor,
    workspaceId: string,
    input: { name: string; description?: string | null; projectIds?: string[] },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = tx.em.create(PrjPortfolioRecord, {
        id: randomUUID(),
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      await this.replacePortfolioProjects(tx, actor, workspaceId, row.id, input.projectIds ?? []);
      return this.readPortfolio(tx, workspaceId, row.id);
    });
  }

  updatePortfolio(
    actor: Actor,
    workspaceId: string,
    portfolioId: string,
    input: { name?: string; description?: string | null; projectIds?: string[] },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjPortfolioRecord, {
        where: { id: portfolioId, workspaceId, deletedAt: IsNull() },
      });
      if (!row) throw new NotFoundError('Portfolio', portfolioId);
      if (input.name !== undefined) row.name = input.name;
      if (input.description !== undefined) row.description = input.description;
      row.updatedAt = new Date();
      await tx.em.save(row);
      if (input.projectIds) await this.replacePortfolioProjects(tx, actor, workspaceId, portfolioId, input.projectIds);
      return this.readPortfolio(tx, workspaceId, portfolioId);
    });
  }

  currentTimer(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.orm.read(async (tx) => {
      await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const timer = await tx.em.findOne(PrjTaskTimerRecord, { where: { userId: actor.userId, workspaceId } });
      return {
        running: Boolean(timer && timer.taskId === taskId),
        timer: timer
          ? { id: timer.id, taskId: timer.taskId, projectId: timer.projectId, startedAt: timer.startedAt }
          : null,
      };
    });
  }

  startTimer(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const existing = await tx.em.findOne(PrjTaskTimerRecord, { where: { userId: actor.userId } });
      if (existing && existing.taskId !== taskId) {
        throw new ConflictError('TIMER_RUNNING', 'Stop the timer on the other task first');
      }
      if (existing) {
        return { running: true, timer: { id: existing.id, taskId, projectId, startedAt: existing.startedAt } };
      }
      const row = tx.em.create(PrjTaskTimerRecord, {
        id: randomUUID(),
        workspaceId,
        projectId,
        taskId: task.id,
        userId: actor.userId,
        startedAt: new Date(),
      });
      await tx.em.save(row);
      return { running: true, timer: { id: row.id, taskId, projectId, startedAt: row.startedAt } };
    });
  }

  stopTimer(actor: Actor, workspaceId: string, projectId: string, taskId: string) {
    return this.orm.run(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const timer = await tx.em.findOne(PrjTaskTimerRecord, { where: { userId: actor.userId, taskId, workspaceId } });
      if (!timer) throw new NotFoundError('Timer');
      const minutes = Math.max(1, Math.round((Date.now() - timer.startedAt.getTime()) / 60_000));
      const employee = await tx.em.findOne(PeoEmployeeRecord, {
        where: { workspaceId, userId: actor.userId, deletedAt: IsNull() },
      });
      if (!employee) {
        throw new ValidationError({ employee: 'Link a People profile before logging timed work to a timesheet' });
      }
      const today = new Date().toISOString().slice(0, 10);
      const weekStart = weekStartOf(today);
      let sheet = await tx.em.findOne(PeoTimesheetRecord, { where: { employeeId: employee.id, weekStart } });
      if (!sheet) {
        sheet = tx.em.create(PeoTimesheetRecord, {
          id: randomUUID(),
          workspaceId,
          employeeId: employee.id,
          weekStart,
          status: 'draft',
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await tx.em.save(sheet);
      }
      if (sheet.status !== 'draft') {
        throw new ConflictError('TIMESHEET_LOCKED', 'This week is already submitted or reviewed');
      }
      await tx.em.save(
        tx.em.create(PeoTimesheetEntryRecord, {
          id: randomUUID(),
          workspaceId,
          timesheetId: sheet.id,
          employeeId: employee.id,
          entryDate: today,
          minutes: Math.min(1440, minutes),
          description: `Timer on ${task.name}`,
          projectId,
          taskId,
          taskName: task.name,
          billable: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      );
      await tx.em.remove(timer);
      return { minutes, taskId };
    });
  }

  getPortal(actor: Actor, workspaceId: string, projectId: string) {
    return this.orm.read(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const portal = await tx.em.findOne(PrjProjectPortalRecord, { where: { projectId, workspaceId } });
      return portal ? { token: portal.token, active: portal.active, href: `/portal/${portal.token}` } : null;
    });
  }

  enablePortal(actor: Actor, workspaceId: string, projectId: string) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      let portal = await tx.em.findOne(PrjProjectPortalRecord, { where: { projectId, workspaceId } });
      if (!portal) {
        portal = tx.em.create(PrjProjectPortalRecord, {
          id: randomUUID(),
          workspaceId,
          projectId,
          token: randomBytes(24).toString('hex'),
          active: true,
          createdBy: actor.userId,
          createdAt: new Date(),
        });
      } else {
        portal.active = true;
      }
      await tx.em.save(portal);
      return { token: portal.token, active: portal.active, href: `/portal/${portal.token}` };
    });
  }

  publicPortal(token: string) {
    return this.orm.read(async (tx) => {
      const portal = await tx.em.findOne(PrjProjectPortalRecord, { where: { token, active: true } });
      if (!portal) throw new NotFoundError('Portal');
      const project = await tx.em.findOne(ProjectRecord, { where: { id: portal.projectId, deletedAt: IsNull() } });
      if (!project) throw new NotFoundError('Portal');
      const status = await tx.em.findOne(CfgOptionRecord, { where: { id: project.statusId } });
      const tasks = await tx.em.find(ProjectTaskRecord, {
        where: { projectId: project.id, deletedAt: IsNull() },
        order: { dueOn: 'ASC' },
      });
      const open = tasks.filter((task) => !task.completedAt);
      const done = tasks.filter((task) => task.completedAt);
      const entries = await tx.em.find(PeoTimesheetEntryRecord, { where: { projectId: project.id } });
      const minutes = entries.reduce((sum, row) => sum + row.minutes, 0);
      const attachments = tasks.length
        ? await tx.em.find(PrjTaskAttachmentRecord, { where: { taskId: In(tasks.map((task) => task.id)) } })
        : [];
      const files = attachments.length
        ? await tx.em.find(StorageFileRecord, {
          where: { id: In(attachments.map((row) => row.fileId)), deletedAt: IsNull() },
        })
        : [];
      const extras = await this.pmo.latestPortalBits(tx, project.id);
      const deals = await tx.em.find(CrmDealRecord, {
        where: { workspaceId: portal.workspaceId, onboardingProjectId: project.id, deletedAt: IsNull() },
      });
      const invoices = deals.length
        ? await tx.em.find(CrmInvoiceRecord, {
          where: { workspaceId: portal.workspaceId, dealId: In(deals.map((deal) => deal.id)), deletedAt: IsNull() },
        })
        : [];
      return {
        project: {
          name: project.name,
          code: project.code,
          status: status?.name ?? 'Planned',
          dueOn: project.dueOn,
          description: project.description,
        },
        progress: tasks.length ? Math.round((done.length / tasks.length) * 100) : 0,
        openTasks: open.length,
        doneTasks: done.length,
        trackedMinutes: minutes,
        trackedHours: Math.round((minutes / 60) * 10) / 10,
        milestones: tasks
          .filter((task) => task.dueOn)
          .slice(0, 40)
          .map((task) => ({
            name: task.name,
            dueOn: task.dueOn,
            done: Boolean(task.completedAt),
          })),
        files: files.map((file) => ({ name: file.fileName, mimeType: file.mimeType })),
        invoices: invoices
          .filter((invoice) => invoice.status !== 'draft' && invoice.status !== 'void')
          .map((invoice) => ({
            number: invoice.invoiceNumber,
            amount: invoice.amount,
            currency: invoice.currency,
            status: invoice.status,
            dueOn: invoice.dueOn,
          })),
        statusUpdate: extras.statusUpdate,
        risks: extras.risks,
      };
    });
  }

  createDealOnboarding(actor: Actor, workspaceId: string, dealId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const deal = await tx.em.findOne(CrmDealRecord, { where: { id: dealId, workspaceId, deletedAt: IsNull() } });
      if (!deal) throw new NotFoundError('Deal', dealId);
      if (deal.status !== 'won') throw new ValidationError({ deal: 'Only won deals can start onboarding' });
      if (deal.onboardingProjectId) {
        return { projectId: deal.onboardingProjectId, created: false };
      }
      const defaults = await this.projectDefaults(tx);
      const id = randomUUID();
      const code = await this.allocateCode(tx, workspaceId, deal.name);
      const now = new Date();
      await tx.em.save(
        tx.em.create(ProjectRecord, {
          id,
          workspaceId,
          name: `${deal.name} onboarding`,
          code,
          description: `Onboarding project for won deal ${deal.name}.`,
          statusId: defaults.statusId,
          priorityId: defaults.priorityId,
          healthId: defaults.healthId,
          startOn: now.toISOString().slice(0, 10),
          dueOn: null,
          currencyId: defaults.currencyId,
          ownerUserId: actor.userId,
          createdBy: actor.userId,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
      );
      await tx.em.save(tx.em.create(ProjectMemberRecord, { projectId: id, userId: actor.userId, role: 'owner' }));
      const taskDefaults = await this.taskDefaults(tx);
      for (const name of ['Kickoff with the customer', 'Collect access and files', 'First delivery review']) {
        await tx.em.save(
          tx.em.create(ProjectTaskRecord, {
            id: randomUUID(),
            projectId: id,
            parentId: null,
            name,
            description: null,
            taskTypeId: taskDefaults.taskTypeId,
            statusId: taskDefaults.statusId,
            priorityId: taskDefaults.priorityId,
            assigneeId: actor.userId,
            assignedBy: actor.userId,
            startOn: null,
            dueOn: null,
            promiseOn: null,
            milestone: false,
            startedAt: null,
            completedAt: null,
            estimateMinutes: null,
            blockedReason: null,
            position: 0,
            sprintId: null,
            storyPoints: null,
            customFields: {},
            createdBy: actor.userId,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          }),
        );
      }
      deal.onboardingProjectId = id;
      await tx.em.save(deal);
      const staffed = await this.pmo.staffOnboarding(tx, workspaceId, id, actor.userId);
      return { projectId: id, created: true, staffed };
    });
  }

  private async readGoal(tx: OrmTx, workspaceId: string, goalId: string) {
    const goal = await tx.em.findOne(PrjGoalRecord, { where: { id: goalId, workspaceId, deletedAt: IsNull() } });
    if (!goal) throw new NotFoundError('Goal', goalId);
    const links = await tx.em.find(PrjGoalProjectRecord, { where: { goalId } });
    return this.goalView(goal, links, await this.projectNames(tx, workspaceId));
  }

  private async readPortfolio(tx: OrmTx, workspaceId: string, portfolioId: string) {
    const portfolio = await tx.em.findOne(PrjPortfolioRecord, {
      where: { id: portfolioId, workspaceId, deletedAt: IsNull() },
    });
    if (!portfolio) throw new NotFoundError('Portfolio', portfolioId);
    const links = await tx.em.find(PrjPortfolioProjectRecord, { where: { portfolioId } });
    return this.portfolioView(portfolio, links, await this.projectNames(tx, workspaceId));
  }

  private goalView(
    goal: PrjGoalRecord,
    links: PrjGoalProjectRecord[],
    projects: Map<string, { id: string; name: string; done: number; total: number }>,
  ) {
    const projectIds = links.filter((link) => link.goalId === goal.id).map((link) => link.projectId);
    const related = projectIds.map((id) => projects.get(id)).filter(Boolean) as Array<{
      id: string;
      name: string;
      done: number;
      total: number;
    }>;
    const total = related.reduce((sum, row) => sum + row.total, 0);
    const done = related.reduce((sum, row) => sum + row.done, 0);
    return {
      id: goal.id,
      name: goal.name,
      description: goal.description,
      status: goal.status,
      targetOn: goal.targetOn,
      ownerUserId: goal.ownerUserId,
      progress: total ? Math.round((done / total) * 100) : 0,
      projects: related.map((row) => ({ id: row.id, name: row.name })),
    };
  }

  private portfolioView(
    portfolio: PrjPortfolioRecord,
    links: PrjPortfolioProjectRecord[],
    projects: Map<string, { id: string; name: string; done: number; total: number }>,
  ) {
    const projectIds = links.filter((link) => link.portfolioId === portfolio.id).map((link) => link.projectId);
    const related = projectIds.map((id) => projects.get(id)).filter(Boolean) as Array<{
      id: string;
      name: string;
      done: number;
      total: number;
    }>;
    const total = related.reduce((sum, row) => sum + row.total, 0);
    const done = related.reduce((sum, row) => sum + row.done, 0);
    return {
      id: portfolio.id,
      name: portfolio.name,
      description: portfolio.description,
      progress: total ? Math.round((done / total) * 100) : 0,
      projects: related.map((row) => ({
        id: row.id,
        name: row.name,
        progress: row.total ? Math.round((row.done / row.total) * 100) : 0,
      })),
    };
  }

  private async projectNames(tx: OrmTx, workspaceId: string) {
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const tasks = projects.length
      ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projects.map((project) => project.id)), deletedAt: IsNull() } })
      : [];
    const map = new Map<string, { id: string; name: string; done: number; total: number }>();
    for (const project of projects) {
      const rows = tasks.filter((task) => task.projectId === project.id);
      map.set(project.id, {
        id: project.id,
        name: project.name,
        done: rows.filter((task) => task.completedAt).length,
        total: rows.length,
      });
    }
    return map;
  }

  private async replaceGoalProjects(tx: OrmTx, actor: Actor, workspaceId: string, goalId: string, projectIds: string[]) {
    await tx.em.delete(PrjGoalProjectRecord, { goalId });
    for (const projectId of [...new Set(projectIds)]) {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      await tx.em.save(tx.em.create(PrjGoalProjectRecord, { goalId, projectId }));
    }
  }

  private async replacePortfolioProjects(
    tx: OrmTx,
    actor: Actor,
    workspaceId: string,
    portfolioId: string,
    projectIds: string[],
  ) {
    await tx.em.delete(PrjPortfolioProjectRecord, { portfolioId });
    for (const projectId of [...new Set(projectIds)]) {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      await tx.em.save(tx.em.create(PrjPortfolioProjectRecord, { portfolioId, projectId }));
    }
  }

  private async projectDefaults(tx: OrmTx) {
    const options = await tx.em.find(CfgOptionRecord, { where: { deletedAt: IsNull() } });
    const pick = (kind: string, codes: string[]) =>
      codes
        .map(
          (code) =>
            options.find((row) => row.kind === kind && row.code === code && row.organizationId === null)?.id ??
            options.find((row) => row.kind === kind && row.code === code)?.id,
        )
        .find(Boolean);
    const statusId = pick('status', ['planned', 'active']);
    const priorityId = pick('priority', ['medium']);
    const healthId = pick('health', ['on_track', 'healthy']);
    const currencyId = pick('currency', ['usd', 'USD', 'inr']);
    if (!statusId || !priorityId || !healthId || !currencyId) {
      throw new ValidationError({ options: 'Default project options are missing' });
    }
    return { statusId, priorityId, healthId, currencyId };
  }

  private async taskDefaults(tx: OrmTx) {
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

  private async allocateCode(tx: OrmTx, workspaceId: string, name: string) {
    const base = name
      .replace(/[^a-zA-Z0-9]+/g, '')
      .slice(0, 6)
      .toUpperCase() || 'WORK';
    for (let i = 0; i < 20; i += 1) {
      const code = i === 0 ? base : `${base}${i}`;
      const existing = await tx.em.findOne(ProjectRecord, { where: { workspaceId, code, deletedAt: IsNull() } });
      if (!existing) return code;
    }
    return `${base}${Date.now().toString().slice(-4)}`;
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
}
