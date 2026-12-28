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
  PrjFreezeWindowRecord,
  PrjQualityItemRecord,
  PrjResourceRequestRecord,
  SvcTicketRecord,
} from '../persistence/work-pmo-delivery.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { pageItems, type WorkListQuery } from './work-page.js';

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

export async function activeFreeze(tx: OrmTx, workspaceId: string, projectId: string, iso = isoToday()) {
  const rows = await tx.em.find(PrjFreezeWindowRecord, { where: { workspaceId } });
  return rows.find((row) => row.startsOn <= iso && row.endsOn >= iso && (!row.projectId || row.projectId === projectId)) ?? null;
}
