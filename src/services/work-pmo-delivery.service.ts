import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CrmInvoiceRecord } from '../persistence/crm-invoice.record.js';
import { MemberRecord } from '../persistence/member.record.js';
import { PeoEmployeeRecord } from '../persistence/peo-employee.record.js';
import { PeoLeaveRequestRecord } from '../persistence/peo-leave-request.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { CrmDealRecord } from '../persistence/work-planning.records.js';
import { PrjCrossDepRecord, PrjHolidayRecord } from '../persistence/work-pmo-operate.records.js';
import {
  PrjCompanyLinkRecord,
  PrjCutoverRecord,
  PrjCutoverStepRecord,
  PrjEscalationRecord,
  PrjFreezeWindowRecord,
  PrjQualityItemRecord,
  PrjResourceRequestRecord,
  PrjSlaRuleRecord,
  SvcTicketRecord,
} from '../persistence/work-pmo-delivery.records.js';
import { PrjRaidItemRecord } from '../persistence/work-pmo.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { pageItems, type WorkListQuery } from './work-page.js';

const DEFAULT_SLA = { criticalDays: 3, highDays: 7, mediumDays: 14, lowDays: 21 };

export class WorkPmoDeliveryService {
  private readonly projects = new ProjectRepository();

  constructor(private readonly orm: OrmUnitOfWork) {}

  people(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const members = await tx.em.find(MemberRecord, { where: { workspaceId, deletedAt: IsNull() } });
      const users = members.length
        ? await tx.em.find(UserRecord, { where: { id: In(members.map((row) => row.userId)) } })
        : [];
      return {
        items: users.map((row) => ({
          id: row.id,
          firstName: row.firstName,
          lastName: row.lastName,
          email: row.email,
        })),
      };
    });
  }

  lookahead(actor: Actor, workspaceId: string, projectId?: string, days = 21, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const windowDays = Math.min(60, Math.max(7, days));
      const today = isoToday();
      const until = addDays(today, windowDays);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter(
        (row) => visible.has(row.id) && (!projectId || row.id === projectId),
      );
      const names = new Map(projects.map((row) => [row.id, row.name]));
      const projectIds = projects.map((row) => row.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const holidays = await tx.em.find(PrjHolidayRecord, { where: { workspaceId } });
      const holidaySet = new Set(holidays.map((row) => row.holidayOn));
      const freezes = await tx.em.find(PrjFreezeWindowRecord, { where: { workspaceId } });
      const deps = await tx.em.find(PrjCrossDepRecord, { where: { workspaceId, status: 'open' } });
      const leaveByUser = await this.leaveWindows(tx, workspaceId);
      const assigneeIds = [...new Set(tasks.map((task) => task.assigneeId).filter((id): id is string => Boolean(id)))];
      const assignees = assigneeIds.length
        ? await tx.em.find(UserRecord, { where: { id: In(assigneeIds) } })
        : [];
      const assigneeNames = new Map(assignees.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
      const items = tasks
        .filter((task) => task.completedAt === null)
        .filter((task) => inWindow(task.startOn, today, until) || inWindow(task.dueOn, today, until) || inWindow(task.promiseOn, today, until) || (task.dueOn != null && task.dueOn < today))
        .map((task) => {
          const due = task.promiseOn ?? task.dueOn;
          const flags: string[] = [];
          if (task.dueOn && task.dueOn < today) flags.push('overdue');
          if (task.blockedReason) flags.push('blocked');
          if (due && holidaySet.has(due)) flags.push('holiday');
          if (due && isWeekend(due)) flags.push('weekend');
          if (due && task.assigneeId && onLeave(leaveByUser.get(task.assigneeId) ?? [], due)) flags.push('leave');
          if (due && freezeHits(freezes, task.projectId, due)) flags.push('freeze');
          if (deps.some((row) => row.fromProjectId === task.projectId)) flags.push('waiting');
          return {
            id: task.id,
            projectId: task.projectId,
            projectName: names.get(task.projectId) ?? '',
            name: task.name,
            startOn: task.startOn,
            dueOn: task.dueOn,
            promiseOn: task.promiseOn,
            assigneeId: task.assigneeId,
            assigneeName: task.assigneeId ? (assigneeNames.get(task.assigneeId) ?? null) : null,
            flags,
          };
        })
        .sort((a, b) => (a.dueOn ?? a.startOn ?? '').localeCompare(b.dueOn ?? b.startOn ?? ''));
      const needle = query.q?.toLowerCase() ?? '';
      const filtered = items.filter((item) => {
        if (query.filter === 'flagged' && item.flags.length === 0) return false;
        if (query.filter && query.filter !== 'all' && query.filter !== 'flagged' && !item.flags.includes(query.filter)) return false;
        if (!needle) return true;
        return `${item.name} ${item.projectName} ${item.assigneeName ?? ''}`.toLowerCase().includes(needle);
      });
      return {
        from: today,
        until,
        holidays: holidays.filter((row) => row.holidayOn >= today && row.holidayOn <= until),
        freezes: freezes
          .filter((row) => row.endsOn >= today && row.startsOn <= until && (!row.projectId || visible.has(row.projectId)))
          .map((row) => this.freezeView(row, names)),
        ...pageItems(filtered, query),
        summary: {
          inWindow: items.length,
          flagged: items.filter((item) => item.flags.length > 0).length,
        },
      };
    });
  }

  flow(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter(
        (row) => visible.has(row.id) && (!projectId || row.id === projectId),
      );
      const names = new Map(projects.map((row) => [row.id, row.name]));
      const projectIds = projects.map((row) => row.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const today = isoToday();
      const open = tasks.filter((task) => task.completedAt === null);
      const wip = open.filter((task) => task.startedAt || (task.startOn && task.startOn <= today));
      const aging = { fresh: 0, week: 0, stale: 0 };
      for (const task of wip) {
        const started = (task.startedAt ? task.startedAt.toISOString().slice(0, 10) : task.startOn) ?? today;
        const age = daysBetween(started, today);
        if (age <= 7) aging.fresh += 1;
        else if (age <= 14) aging.week += 1;
        else aging.stale += 1;
      }
      const since = addDays(today, -30);
      const done = tasks.filter((task) => task.completedAt && task.completedAt.toISOString().slice(0, 10) >= since);
      const cycleDays = done
        .map((task) => {
          const start = task.startedAt ?? task.createdAt;
          return Math.max(0, Math.round((task.completedAt!.getTime() - start.getTime()) / 86_400_000));
        })
        .filter((value) => Number.isFinite(value));
      const avgCycle = cycleDays.length ? Number((cycleDays.reduce((sum, value) => sum + value, 0) / cycleDays.length).toFixed(1)) : 0;
      const throughput = tasks.filter((task) => task.completedAt && task.completedAt.toISOString().slice(0, 10) >= addDays(today, -14)).length;
      const needle = query.q?.toLowerCase() ?? '';
      const rows = wip
        .map((task) => ({
          id: task.id,
          projectId: task.projectId,
          projectName: names.get(task.projectId) ?? '',
          name: task.name,
          startedOn: task.startedAt ? task.startedAt.toISOString().slice(0, 10) : task.startOn,
          dueOn: task.dueOn,
          blockedReason: task.blockedReason,
        }))
        .filter((item) => {
          if (query.filter === 'blocked' && !item.blockedReason) return false;
          if (!needle) return true;
          return `${item.name} ${item.projectName}`.toLowerCase().includes(needle);
        });
      return {
        open: open.length,
        wip: wip.length,
        blocked: open.filter((task) => Boolean(task.blockedReason)).length,
        aging,
        avgCycleDays: avgCycle,
        throughput14: throughput,
        ...pageItems(rows, query),
      };
    });
  }

  aging(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const rules = await this.slaOf(tx, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const items = await tx.em.find(PrjRaidItemRecord, {
        where: { workspaceId, deletedAt: IsNull(), ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'ASC' },
      });
      const today = isoToday();
      const open = items.filter(
        (row) => visible.has(row.projectId) && row.status !== 'closed' && (row.kind === 'issue' || row.kind === 'risk'),
      );
      const openItems = open.map((row) => {
        const due = row.slaDueOn ?? addDays(row.createdAt.toISOString().slice(0, 10), slaDays(rules, row.severity));
        const ageDays = daysBetween(row.createdAt.toISOString().slice(0, 10), today);
        return {
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          title: row.title,
          kind: row.kind,
          severity: row.severity,
          ageDays,
          slaDueOn: due,
          breached: due < today,
          residualScore:
            row.residualProbability && row.residualImpact ? row.residualProbability * row.residualImpact : null,
          responseStrategy: row.responseStrategy,
        };
      });
      return {
        sla: rules,
        ...pageItems(openItems, query),
        breached: openItems.filter((item) => item.breached).length,
      };
    });
  }

  getSla(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      return this.slaOf(tx, workspaceId);
    });
  }

  saveSla(
    actor: Actor,
    workspaceId: string,
    input: { criticalDays?: number; highDays?: number; mediumDays?: number; lowDays?: number },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      let row = await tx.em.findOne(PrjSlaRuleRecord, { where: { workspaceId } });
      if (!row) {
        row = tx.em.create(PrjSlaRuleRecord, {
          workspaceId,
          ...DEFAULT_SLA,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        });
      }
      if (input.criticalDays !== undefined) row.criticalDays = input.criticalDays;
      if (input.highDays !== undefined) row.highDays = input.highDays;
      if (input.mediumDays !== undefined) row.mediumDays = input.mediumDays;
      if (input.lowDays !== undefined) row.lowDays = input.lowDays;
      row.updatedBy = actor.userId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.slaView(row);
    });
  }

  listFreezes(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const rows = await tx.em.find(PrjFreezeWindowRecord, { where: { workspaceId }, order: { startsOn: 'ASC' } });
      const items = rows
        .filter((row) => !row.projectId || visible.has(row.projectId))
        .filter((row) => !projectId || !row.projectId || row.projectId === projectId)
        .map((row) => this.freezeView(row, names));
      return pageItems(items, query);
    });
  }

  createFreeze(
    actor: Actor,
    workspaceId: string,
    input: { projectId?: string | null; name: string; startsOn: string; endsOn: string; reason?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (input.projectId) await this.visibleProject(tx, actor, workspaceId, input.projectId);
      if (input.endsOn < input.startsOn) throw new ValidationError({ endsOn: 'Freeze end must be on or after the start' });
      const row = tx.em.create(PrjFreezeWindowRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId ?? null,
        name: input.name,
        startsOn: input.startsOn,
        endsOn: input.endsOn,
        reason: input.reason ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      const names = await this.projectNameMap(tx, workspaceId);
      return this.freezeView(row, names);
    });
  }

  deleteFreeze(actor: Actor, workspaceId: string, freezeId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await tx.em.findOne(PrjFreezeWindowRecord, { where: { id: freezeId, workspaceId } });
      if (!row) throw new NotFoundError('Freeze window', freezeId);
      if (row.projectId) await this.visibleProject(tx, actor, workspaceId, row.projectId);
      await tx.em.remove(row);
    });
  }

  listEscalations(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const rows = await tx.em.find(PrjEscalationRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const ownerIds = [...new Set(rows.map((row) => row.ownerUserId).filter((id): id is string => Boolean(id)))];
      const owners = ownerIds.length ? await tx.em.find(UserRecord, { where: { id: In(ownerIds) } }) : [];
      const ownerNames = new Map(owners.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
      const all = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => this.escalationView(row, names, ownerNames));
      const filtered = all.filter((row) => {
        if (!query.status || query.status === 'all') return true;
        if (query.status === 'open') return row.status !== 'resolved';
        return row.status === query.status;
      });
      return {
        ...pageItems(filtered, query),
        summary: {
          open: all.filter((row) => row.status === 'open').length,
          acked: all.filter((row) => row.status === 'acked').length,
          resolved: all.filter((row) => row.status === 'resolved').length,
        },
      };
    });
  }

  createEscalation(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; raidId?: string | null; title: string; reason?: string | null; ownerUserId?: string | null; dueOn?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      if (input.raidId) {
        const raid = await tx.em.findOne(PrjRaidItemRecord, {
          where: { id: input.raidId, workspaceId, deletedAt: IsNull() },
        });
        if (!raid || raid.projectId !== input.projectId) throw new NotFoundError('RAID item', input.raidId);
      }
      const row = tx.em.create(PrjEscalationRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        raidId: input.raidId ?? null,
        title: input.title,
        reason: input.reason ?? null,
        status: 'open',
        ownerUserId: input.ownerUserId ?? actor.userId,
        dueOn: input.dueOn ?? null,
        raisedBy: actor.userId,
        createdAt: new Date(),
        resolvedAt: null,
      });
      await tx.em.save(row);
      const names = await this.projectNameMap(tx, workspaceId);
      return this.escalationView(row, names);
    });
  }

  updateEscalation(
    actor: Actor,
    workspaceId: string,
    escalationId: string,
    input: { status?: 'open' | 'acked' | 'resolved'; ownerUserId?: string | null; dueOn?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjEscalationRecord, { where: { id: escalationId, workspaceId } });
      if (!row) throw new NotFoundError('Escalation', escalationId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (input.status) {
        row.status = input.status;
        row.resolvedAt = input.status === 'resolved' ? new Date() : null;
      }
      if (input.ownerUserId !== undefined) row.ownerUserId = input.ownerUserId;
      if (input.dueOn !== undefined) row.dueOn = input.dueOn;
      await tx.em.save(row);
      const names = await this.projectNameMap(tx, workspaceId);
      return this.escalationView(row, names);
    });
  }

  getCutover(actor: Actor, workspaceId: string, projectId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      return this.cutoverView(tx, projectId, query);
    });
  }

  saveCutover(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: {
      goLiveOn?: string | null;
      hypercareUntil?: string | null;
      freezeStartsOn?: string | null;
      status?: PrjCutoverRecord['status'];
      rollbackPlan?: string | null;
      notes?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      let row = await tx.em.findOne(PrjCutoverRecord, { where: { projectId } });
      if (!row) {
        row = tx.em.create(PrjCutoverRecord, {
          projectId,
          workspaceId,
          goLiveOn: null,
          hypercareUntil: null,
          freezeStartsOn: null,
          status: 'planned',
          rollbackPlan: null,
          notes: null,
          updatedAt: new Date(),
        });
      }
      if (input.goLiveOn !== undefined) row.goLiveOn = input.goLiveOn;
      if (input.hypercareUntil !== undefined) row.hypercareUntil = input.hypercareUntil;
      if (input.freezeStartsOn !== undefined) row.freezeStartsOn = input.freezeStartsOn;
      if (input.status !== undefined) row.status = input.status;
      if (input.rollbackPlan !== undefined) row.rollbackPlan = input.rollbackPlan;
      if (input.notes !== undefined) row.notes = input.notes;
      row.updatedAt = new Date();
      await tx.em.save(row);
      if (row.freezeStartsOn && row.goLiveOn && row.goLiveOn >= row.freezeStartsOn) {
        const existing = await tx.em.find(PrjFreezeWindowRecord, { where: { workspaceId, projectId } });
        const named = existing.find((item) => item.name === 'Go-live freeze');
        if (named) {
          named.startsOn = row.freezeStartsOn;
          named.endsOn = row.goLiveOn;
          await tx.em.save(named);
        } else {
          await tx.em.save(
            tx.em.create(PrjFreezeWindowRecord, {
              id: randomUUID(),
              workspaceId,
              projectId,
              name: 'Go-live freeze',
              startsOn: row.freezeStartsOn,
              endsOn: row.goLiveOn,
              reason: 'Protect the cutover window',
              createdBy: actor.userId,
              createdAt: new Date(),
            }),
          );
        }
      }
      return this.cutoverView(tx, projectId);
    });
  }

  addCutoverStep(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: { title: string; kind?: PrjCutoverStepRecord['kind']; ownerUserId?: string | null; dueOn?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const row = tx.em.create(PrjCutoverStepRecord, {
        id: randomUUID(),
        workspaceId,
        projectId,
        title: input.title,
        kind: input.kind ?? 'prep',
        ownerUserId: input.ownerUserId ?? actor.userId,
        dueOn: input.dueOn ?? null,
        status: 'open',
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return this.cutoverView(tx, projectId);
    });
  }

  updateCutoverStep(actor: Actor, workspaceId: string, stepId: string, input: { status?: 'open' | 'done' }) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjCutoverStepRecord, { where: { id: stepId, workspaceId } });
      if (!row) throw new NotFoundError('Cutover step', stepId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (input.status) row.status = input.status;
      await tx.em.save(row);
      return this.cutoverView(tx, row.projectId);
    });
  }

  listCompanyLinks(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const rows = await tx.em.find(PrjCompanyLinkRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const visibleRows = rows.filter((row) => visible.has(row.projectId));
      const labels = await this.companyLabels(tx, workspaceId, visibleRows);
      const items = visibleRows.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        projectName: names.get(row.projectId) ?? '',
        kind: row.kind,
        targetId: row.targetId,
        label: labels.get(`${row.kind}:${row.targetId}`) ?? row.targetId,
        note: row.note,
      }));
      return pageItems(items, query);
    });
  }

  companyCatalog(actor: Actor, workspaceId: string, kind: PrjCompanyLinkRecord['kind']) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (kind === 'deal') {
        const rows = await tx.em.find(CrmDealRecord, { where: { workspaceId, deletedAt: IsNull() }, take: 80 });
        return { items: rows.map((row) => ({ id: row.id, label: `${row.name} · ${row.status}` })) };
      }
      if (kind === 'invoice') {
        const rows = await tx.em.find(CrmInvoiceRecord, { where: { workspaceId, deletedAt: IsNull() }, take: 80 });
        return { items: rows.map((row) => ({ id: row.id, label: `${row.invoiceNumber} · ${row.status}` })) };
      }
      if (kind === 'ticket') {
        const rows = await tx.em.find(SvcTicketRecord, { where: { workspaceId, deletedAt: IsNull() }, take: 80 });
        return { items: rows.map((row) => ({ id: row.id, label: `${row.number} · ${row.subject}` })) };
      }
      const rows = await tx.em.find(PeoLeaveRequestRecord, { where: { workspaceId }, take: 80 });
      return { items: rows.map((row) => ({ id: row.id, label: `Leave ${row.startDate} → ${row.endDate} · ${row.status}` })) };
    });
  }

  createCompanyLink(
    actor: Actor,
    workspaceId: string,
    input: { projectId: string; kind: PrjCompanyLinkRecord['kind']; targetId: string; note?: string | null },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      await this.requireCompanyTarget(tx, workspaceId, input.kind, input.targetId);
      const existing = await tx.em.findOne(PrjCompanyLinkRecord, {
        where: { projectId: input.projectId, kind: input.kind, targetId: input.targetId },
      });
      if (existing) throw new ConflictError('COMPANY_LINK_EXISTS', 'That company record is already linked to the project');
      const row = tx.em.create(PrjCompanyLinkRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        kind: input.kind,
        targetId: input.targetId,
        note: input.note ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, projectId: row.projectId, kind: row.kind, targetId: row.targetId, note: row.note };
    });
  }

  deleteCompanyLink(actor: Actor, workspaceId: string, linkId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjCompanyLinkRecord, { where: { id: linkId, workspaceId } });
      if (!row) throw new NotFoundError('Company link', linkId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      await tx.em.remove(row);
    });
  }

  listResourceRequests(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const rows = await tx.em.find(PrjResourceRequestRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const users = rows.length ? await tx.em.find(UserRecord, { where: { id: In(rows.map((row) => row.userId)) } }) : [];
      const userMap = new Map(users.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
      const leaveByUser = await this.leaveWindows(tx, workspaceId);
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          userId: row.userId,
          personName: userMap.get(row.userId) ?? 'Person',
          hours: Number(row.hours),
          startOn: row.startOn,
          endOn: row.endOn,
          reason: row.reason,
          status: row.status,
          leaveConflict: Boolean(
            row.startOn &&
              row.endOn &&
              (leaveByUser.get(row.userId) ?? []).some((leave) => leave.start <= row.endOn! && leave.end >= row.startOn!),
          ),
        }));
      return {
        ...pageItems(items, query),
        pending: items.filter((row) => row.status === 'pending').length,
      };
    });
  }

  createResourceRequest(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      userId: string;
      hours: number;
      startOn?: string | null;
      endOn?: string | null;
      reason?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      const member = await tx.em.findOne(MemberRecord, {
        where: { workspaceId, userId: input.userId, deletedAt: IsNull() },
      });
      if (!member) throw new NotFoundError('Member', input.userId);
      if (input.hours <= 0) throw new ValidationError({ hours: 'Hours must be greater than zero' });
      const row = tx.em.create(PrjResourceRequestRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        userId: input.userId,
        hours: String(input.hours),
        startOn: input.startOn ?? null,
        endOn: input.endOn ?? null,
        reason: input.reason ?? null,
        status: 'pending',
        requestedBy: actor.userId,
        decidedBy: null,
        decidedAt: null,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, status: row.status };
    });
  }

  decideResourceRequest(actor: Actor, workspaceId: string, requestId: string, status: 'approved' | 'rejected') {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjResourceRequestRecord, { where: { id: requestId, workspaceId } });
      if (!row) throw new NotFoundError('Resource request', requestId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (row.status !== 'pending') throw new ConflictError('REQUEST_DECIDED', 'That resource request is already decided');
      row.status = status;
      row.decidedBy = actor.userId;
      row.decidedAt = new Date();
      await tx.em.save(row);
      return { id: row.id, status: row.status };
    });
  }

  listQuality(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const names = await this.projectNameMap(tx, workspaceId);
      const rows = await tx.em.find(PrjQualityItemRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const items = rows
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: names.get(row.projectId) ?? '',
          taskId: row.taskId,
          title: row.title,
          kind: row.kind,
          severity: row.severity,
          status: row.status,
        }));
      return {
        ...pageItems(items, query),
        open: items.filter((row) => row.status === 'open').length,
      };
    });
  }

  createQuality(
    actor: Actor,
    workspaceId: string,
    input: {
      projectId: string;
      taskId?: string | null;
      title: string;
      kind?: PrjQualityItemRecord['kind'];
      severity?: PrjQualityItemRecord['severity'];
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      if (input.taskId) {
        const task = await tx.em.findOne(ProjectTaskRecord, { where: { id: input.taskId, deletedAt: IsNull() } });
        if (!task || task.projectId !== input.projectId) throw new NotFoundError('Task', input.taskId);
      }
      const row = tx.em.create(PrjQualityItemRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        taskId: input.taskId ?? null,
        title: input.title,
        kind: input.kind ?? 'check',
        severity: input.severity ?? 'medium',
        status: 'open',
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, title: row.title, status: row.status };
    });
  }

  updateQuality(actor: Actor, workspaceId: string, itemId: string, input: { status?: PrjQualityItemRecord['status'] }) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjQualityItemRecord, { where: { id: itemId, workspaceId } });
      if (!row) throw new NotFoundError('Quality item', itemId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (input.status) row.status = input.status;
      await tx.em.save(row);
      return { id: row.id, status: row.status };
    });
  }

  async runScheduledDelivery() {
    return this.orm.run(async (tx) => {
      const workspaces = await tx.em.find(ProjectRecord, { where: { deletedAt: IsNull() } });
      const workspaceIds = [...new Set(workspaces.map((row) => row.workspaceId))];
      const today = isoToday();
      for (const workspaceId of workspaceIds) {
        const rules = await this.slaOf(tx, workspaceId);
        const issues = await tx.em.find(PrjRaidItemRecord, { where: { workspaceId, deletedAt: IsNull() } });
        for (const item of issues) {
          if (item.status === 'closed' || (item.kind !== 'issue' && item.kind !== 'risk')) continue;
          const due = item.slaDueOn ?? addDays(item.createdAt.toISOString().slice(0, 10), slaDays(rules, item.severity));
          if (due >= today) continue;
          const existing = await tx.em.findOne(PrjEscalationRecord, {
            where: { workspaceId, raidId: item.id, status: In(['open', 'acked']) },
          });
          if (existing) continue;
          await tx.em.save(
            tx.em.create(PrjEscalationRecord, {
              id: randomUUID(),
              workspaceId,
              projectId: item.projectId,
              raidId: item.id,
              title: `SLA breach: ${item.title}`,
              reason: `Open since ${item.createdAt.toISOString().slice(0, 10)}; SLA due ${due}`,
              status: 'open',
              ownerUserId: item.ownerUserId,
              dueOn: today,
              raisedBy: item.createdBy,
              createdAt: new Date(),
              resolvedAt: null,
            }),
          );
        }
      }
    });
  }

  private async cutoverView(tx: OrmTx, projectId: string, query: WorkListQuery = {}) {
    const row = await tx.em.findOne(PrjCutoverRecord, { where: { projectId } });
    const steps = await tx.em.find(PrjCutoverStepRecord, { where: { projectId }, order: { createdAt: 'ASC' } });
    const items = steps.map((step) => ({
      id: step.id,
      title: step.title,
      kind: step.kind,
      ownerUserId: step.ownerUserId,
      dueOn: step.dueOn,
      status: step.status,
    }));
    const paged = pageItems(items, query);
    return {
      projectId,
      goLiveOn: row?.goLiveOn ?? null,
      hypercareUntil: row?.hypercareUntil ?? null,
      freezeStartsOn: row?.freezeStartsOn ?? null,
      status: row?.status ?? 'planned',
      rollbackPlan: row?.rollbackPlan ?? null,
      notes: row?.notes ?? null,
      steps: paged.items,
      stepTotal: paged.total,
      page: paged.page,
      pageSize: paged.pageSize,
    };
  }

  private async companyLabels(tx: OrmTx, workspaceId: string, rows: PrjCompanyLinkRecord[]) {
    const labels = new Map<string, string>();
    const deals = rows.filter((row) => row.kind === 'deal').map((row) => row.targetId);
    const invoices = rows.filter((row) => row.kind === 'invoice').map((row) => row.targetId);
    const tickets = rows.filter((row) => row.kind === 'ticket').map((row) => row.targetId);
    const leaves = rows.filter((row) => row.kind === 'leave').map((row) => row.targetId);
    if (deals.length) {
      for (const row of await tx.em.find(CrmDealRecord, { where: { id: In(deals), workspaceId } })) {
        labels.set(`deal:${row.id}`, row.name);
      }
    }
    if (invoices.length) {
      for (const row of await tx.em.find(CrmInvoiceRecord, { where: { id: In(invoices), workspaceId } })) {
        labels.set(`invoice:${row.id}`, row.invoiceNumber);
      }
    }
    if (tickets.length) {
      for (const row of await tx.em.find(SvcTicketRecord, { where: { id: In(tickets), workspaceId } })) {
        labels.set(`ticket:${row.id}`, `${row.number} ${row.subject}`);
      }
    }
    if (leaves.length) {
      for (const row of await tx.em.find(PeoLeaveRequestRecord, { where: { id: In(leaves), workspaceId } })) {
        labels.set(`leave:${row.id}`, `Leave ${row.startDate} → ${row.endDate}`);
      }
    }
    return labels;
  }

  private async requireCompanyTarget(tx: OrmTx, workspaceId: string, kind: PrjCompanyLinkRecord['kind'], targetId: string) {
    if (kind === 'deal') {
      const row = await tx.em.findOne(CrmDealRecord, { where: { id: targetId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Deal', targetId);
      return;
    }
    if (kind === 'invoice') {
      const row = await tx.em.findOne(CrmInvoiceRecord, { where: { id: targetId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Invoice', targetId);
      return;
    }
    if (kind === 'ticket') {
      const row = await tx.em.findOne(SvcTicketRecord, { where: { id: targetId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Ticket', targetId);
      return;
    }
    const row = await tx.em.findOne(PeoLeaveRequestRecord, { where: { id: targetId, workspaceId } });
    if (!row) throw new NotFoundError('Leave request', targetId);
  }

  private async leaveWindows(tx: OrmTx, workspaceId: string) {
    const employees = await tx.em.find(PeoEmployeeRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const leave = employees.length
      ? await tx.em
          .createQueryBuilder(PeoLeaveRequestRecord, 'l')
          .where('l.workspaceId = :workspaceId AND l.status = :status AND l.employeeId IN (:...ids)', {
            workspaceId,
            status: 'approved',
            ids: employees.map((row) => row.id),
          })
          .getMany()
      : [];
    const map = new Map<string, { start: string; end: string }[]>();
    for (const employee of employees) {
      if (!employee.userId) continue;
      map.set(
        employee.userId,
        leave.filter((row) => row.employeeId === employee.id).map((row) => ({ start: row.startDate, end: row.endDate })),
      );
    }
    return map;
  }

  private async slaOf(tx: OrmTx, workspaceId: string) {
    const row = await tx.em.findOne(PrjSlaRuleRecord, { where: { workspaceId } });
    return row ? this.slaView(row) : { ...DEFAULT_SLA };
  }

  private slaView(row: PrjSlaRuleRecord) {
    return {
      criticalDays: row.criticalDays,
      highDays: row.highDays,
      mediumDays: row.mediumDays,
      lowDays: row.lowDays,
    };
  }

  private freezeView(row: PrjFreezeWindowRecord, names: Map<string, string>) {
    return {
      id: row.id,
      projectId: row.projectId,
      projectName: row.projectId ? (names.get(row.projectId) ?? 'Project') : 'Company',
      name: row.name,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      reason: row.reason,
    };
  }

  private escalationView(row: PrjEscalationRecord, names: Map<string, string>, ownerNames = new Map<string, string>()) {
    return {
      id: row.id,
      projectId: row.projectId,
      projectName: names.get(row.projectId) ?? '',
      raidId: row.raidId,
      title: row.title,
      reason: row.reason,
      status: row.status,
      ownerUserId: row.ownerUserId,
      ownerName: row.ownerUserId ? (ownerNames.get(row.ownerUserId) ?? null) : null,
      dueOn: row.dueOn,
      createdAt: row.createdAt,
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

function isoToday() {
  return new Date().toISOString().slice(0, 10);
}

function addDays(iso: string, days: number) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function inWindow(value: string | null, from: string, until: string) {
  return Boolean(value && value >= from && value <= until);
}

function isWeekend(iso: string) {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function onLeave(windows: { start: string; end: string }[], iso: string) {
  return windows.some((row) => row.start <= iso && row.end >= iso);
}

function freezeHits(rows: PrjFreezeWindowRecord[], projectId: string, iso: string) {
  return rows.some((row) => row.startsOn <= iso && row.endsOn >= iso && (!row.projectId || row.projectId === projectId));
}

function slaDays(rules: { criticalDays: number; highDays: number; mediumDays: number; lowDays: number }, severity: string) {
  if (severity === 'critical') return rules.criticalDays;
  if (severity === 'high') return rules.highDays;
  if (severity === 'low') return rules.lowDays;
  return rules.mediumDays;
}

export async function activeFreeze(tx: OrmTx, workspaceId: string, projectId: string, iso = isoToday()) {
  const rows = await tx.em.find(PrjFreezeWindowRecord, { where: { workspaceId } });
  return rows.find((row) => row.startsOn <= iso && row.endsOn >= iso && (!row.projectId || row.projectId === projectId)) ?? null;
}
