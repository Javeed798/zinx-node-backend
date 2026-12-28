import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';

import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { ProjectRecord } from '../persistence/project.record.js';
import {
  PrjBenefitRecord,
  PrjCloseoutRecord,
  PrjHolidayRecord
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
