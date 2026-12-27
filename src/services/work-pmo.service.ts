import { randomBytes, randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import { CrmInvoiceRecord } from '../persistence/crm-invoice.record.js';
import { MemberRecord } from '../persistence/member.record.js';
import { PeoEmployeeRecord } from '../persistence/peo-employee.record.js';
import { PeoLeaveRequestRecord } from '../persistence/peo-leave-request.record.js';
import { ProjectMemberRecord } from '../persistence/project-member.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { ProjectTaskRecord } from '../persistence/project-task.record.js';
import { PrjHolidayRecord } from '../persistence/work-pmo-operate.records.js';
import { PrjSprintRecord } from '../persistence/prj-sprint.record.js';
import { RoleRecord } from '../persistence/role.record.js';
import { UserRecord } from '../persistence/user.record.js';
import { UserRoleRecord } from '../persistence/user-role.record.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import { CrmDealRecord, PeoTimesheetEntryRecord } from '../persistence/work-planning.records.js';
import {
  PrjGuestInviteRecord,
  PrjRaidItemRecord,
  PrjStatusUpdateRecord,
  PrjWorkAlertRecord,
  PrjWorkRuleRecord,
} from '../persistence/work-pmo.records.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { pageItems, type WorkListQuery } from './work-page.js';
import type { WorkspaceNotificationDispatch } from './workspace-notification-dispatch.js';

type RaidInput = {
  projectId: string;
  kind: PrjRaidItemRecord['kind'];
  title: string;
  detail?: string | null;
  status?: PrjRaidItemRecord['status'];
  severity?: PrjRaidItemRecord['severity'];
  probability?: number;
  impact?: number;
  responseStrategy?: 'avoid' | 'mitigate' | 'transfer' | 'accept' | null;
  residualProbability?: number | null;
  residualImpact?: number | null;
  responseNote?: string | null;
  slaDueOn?: string | null;
  ownerUserId?: string | null;
  dueOn?: string | null;
  linkedTaskId?: string | null;
  linkedDealId?: string | null;
};

export class WorkPmoService {
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly notifications: WorkspaceNotificationDispatch,
  ) {}

  listRaid(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const items = await tx.em.find(PrjRaidItemRecord, {
        where: { workspaceId, deletedAt: IsNull(), ...(projectId ? { projectId } : {}) },
        order: { updatedAt: 'DESC' },
      });
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = await this.projectNameMap(tx, workspaceId);
      const owners = await this.userNameMap(
        tx,
        items.map((row) => row.ownerUserId).filter((id): id is string => Boolean(id)),
      );
      const all = items
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          ...this.raidView(row),
          projectName: projects.get(row.projectId) ?? '',
          ownerName: row.ownerUserId ? (owners.get(row.ownerUserId) ?? null) : null,
        }));
      const openItems = all.filter((row) => row.status !== 'closed');
      const needle = query.q?.toLowerCase() ?? '';
      const filtered = all.filter((row) => {
        if (query.filter === 'open' && row.status === 'closed') return false;
        if (query.filter && query.filter !== 'all' && query.filter !== 'open' && row.kind !== query.filter) return false;
        if (!needle) return true;
        return `${row.title} ${row.projectName} ${row.ownerName ?? ''}`.toLowerCase().includes(needle);
      });
      return {
        ...pageItems(filtered, query),
        summary: {
          open: openItems.length,
          critical: openItems.filter((row) => row.severity === 'critical' || (row.score ?? 0) >= 17).length,
          withTasks: all.filter((row) => row.linkedTaskId).length,
          closed: all.filter((row) => row.status === 'closed').length,
        },
      };
    });
  }

  createRaid(actor: Actor, workspaceId: string, input: RaidInput) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, input.projectId);
      if (input.linkedDealId) {
        const deal = await tx.em.findOne(CrmDealRecord, {
          where: { id: input.linkedDealId, workspaceId, deletedAt: IsNull() },
        });
        if (!deal) throw new NotFoundError('Deal', input.linkedDealId);
      }
      const now = new Date();
      const probability = input.probability ?? 3;
      const impact = input.impact ?? 3;
      const row = tx.em.create(PrjRaidItemRecord, {
        id: randomUUID(),
        workspaceId,
        projectId: input.projectId,
        kind: input.kind,
        title: input.title,
        detail: input.detail ?? null,
        status: input.status ?? 'open',
        probability,
        impact,
        responseStrategy: input.responseStrategy ?? null,
        residualProbability: input.residualProbability ?? null,
        residualImpact: input.residualImpact ?? null,
        responseNote: input.responseNote ?? null,
        slaDueOn: input.slaDueOn ?? null,
        severity: input.severity ?? severityFromScore(probability, impact),
        ownerUserId: input.ownerUserId ?? actor.userId,
        dueOn: input.dueOn ?? null,
        linkedTaskId: input.linkedTaskId ?? null,
        linkedDealId: input.linkedDealId ?? null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return this.raidView(row);
    });
  }

  updateRaid(actor: Actor, workspaceId: string, raidId: string, input: Partial<RaidInput>) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjRaidItemRecord, { where: { id: raidId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('RAID item', raidId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      if (input.kind !== undefined) row.kind = input.kind;
      if (input.title !== undefined) row.title = input.title;
      if (input.detail !== undefined) row.detail = input.detail;
      if (input.status !== undefined) row.status = input.status;
      if (input.probability !== undefined) row.probability = input.probability;
      if (input.impact !== undefined) row.impact = input.impact;
      if (input.responseStrategy !== undefined) row.responseStrategy = input.responseStrategy;
      if (input.residualProbability !== undefined) row.residualProbability = input.residualProbability;
      if (input.residualImpact !== undefined) row.residualImpact = input.residualImpact;
      if (input.responseNote !== undefined) row.responseNote = input.responseNote;
      if (input.slaDueOn !== undefined) row.slaDueOn = input.slaDueOn;
      if (input.severity !== undefined) row.severity = input.severity;
      else if (input.probability !== undefined || input.impact !== undefined) {
        row.severity = severityFromScore(row.probability, row.impact);
      }
      if (input.ownerUserId !== undefined) row.ownerUserId = input.ownerUserId;
      if (input.dueOn !== undefined) row.dueOn = input.dueOn;
      if (input.linkedTaskId !== undefined) row.linkedTaskId = input.linkedTaskId;
      if (input.linkedDealId !== undefined) row.linkedDealId = input.linkedDealId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.raidView(row);
    });
  }

  deleteRaid(actor: Actor, workspaceId: string, raidId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(PrjRaidItemRecord, { where: { id: raidId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('RAID item', raidId);
      await this.visibleProject(tx, actor, workspaceId, row.projectId);
      row.deletedAt = new Date();
      await tx.em.save(row);
    });
  }

  listUpdates(actor: Actor, workspaceId: string, projectId?: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      if (projectId) await this.visibleProject(tx, actor, workspaceId, projectId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const updates = await tx.em.find(PrjStatusUpdateRecord, {
        where: { workspaceId, ...(projectId ? { projectId } : {}) },
        order: { createdAt: 'DESC' },
      });
      const projects = await this.projectNameMap(tx, workspaceId);
      const all = updates
        .filter((row) => visible.has(row.projectId))
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          projectName: projects.get(row.projectId) ?? '',
          health: row.health,
          summary: row.summary,
          accomplishments: row.accomplishments,
          blockers: row.blockers,
          nextSteps: row.nextSteps,
          createdAt: row.createdAt,
        }));
      const health = query.health && query.health !== 'all' ? query.health : undefined;
      const filtered = health ? all.filter((row) => row.health === health) : all;
      return {
        ...pageItems(filtered, query),
        summary: {
          updates: all.length,
          onTrack: all.filter((row) => row.health === 'on_track').length,
          atRisk: all.filter((row) => row.health === 'at_risk').length,
          offTrack: all.filter((row) => row.health === 'off_track').length,
        },
      };
    });
  }

  createUpdate(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: {
      health: PrjStatusUpdateRecord['health'];
      summary: string;
      accomplishments?: string | null;
      blockers?: string | null;
      nextSteps?: string | null;
    },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const row = tx.em.create(PrjStatusUpdateRecord, {
        id: randomUUID(),
        workspaceId,
        projectId,
        health: input.health,
        summary: input.summary,
        accomplishments: input.accomplishments ?? null,
        blockers: input.blockers ?? null,
        nextSteps: input.nextSteps ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      const healthId = await this.healthOptionId(tx, input.health);
      if (healthId) {
        const project = await tx.em.findOne(ProjectRecord, { where: { id: projectId } });
        if (project) {
          project.healthId = healthId;
          project.updatedAt = new Date();
          await tx.em.save(project);
        }
      }
      return row;
    });
  }

  getRules(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      return this.rulesView(await this.ensureRules(tx, workspaceId, actor.userId));
    });
  }

  updateRules(
    actor: Actor,
    workspaceId: string,
    input: Partial<{
      overdueAlerts: boolean;
      sprintClose: boolean;
      invoiceReady: boolean;
      healthFromSlip: boolean;
      staleUpdates: boolean;
      escalateRaid: boolean;
      staleDays: number;
    }>,
  ) {
    return this.orm.run(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const row = await this.ensureRules(tx, workspaceId, actor.userId);
      if (input.overdueAlerts !== undefined) row.overdueAlerts = input.overdueAlerts;
      if (input.sprintClose !== undefined) row.sprintClose = input.sprintClose;
      if (input.invoiceReady !== undefined) row.invoiceReady = input.invoiceReady;
      if (input.healthFromSlip !== undefined) row.healthFromSlip = input.healthFromSlip;
      if (input.staleUpdates !== undefined) row.staleUpdates = input.staleUpdates;
      if (input.escalateRaid !== undefined) row.escalateRaid = input.escalateRaid;
      if (input.staleDays !== undefined) row.staleDays = input.staleDays;
      row.updatedBy = actor.userId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.rulesView(row);
    });
  }

  listAlerts(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const items = await tx.em.find(PrjWorkAlertRecord, {
        where: { workspaceId },
        order: { createdAt: 'DESC' },
        take: 80,
      });
      return { items };
    });
  }

  commandCenter(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      const visible = await this.visibleIds(tx, actor, workspaceId);
      const projects = (await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } })).filter((row) =>
        visible.has(row.id),
      );
      const projectIds = projects.map((row) => row.id);
      const tasks = projectIds.length
        ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
        : [];
      const today = new Date().toISOString().slice(0, 10);
      const overdue = tasks.filter((task) => task.completedAt === null && task.dueOn && task.dueOn < today);
      const raid = projectIds.length
        ? await tx.em.find(PrjRaidItemRecord, {
            where: { workspaceId, deletedAt: IsNull(), projectId: In(projectIds) },
          })
        : [];
      const openRaid = raid.filter((row) => row.status !== 'closed');
      const updates = projectIds.length
        ? await tx.em.find(PrjStatusUpdateRecord, {
            where: { workspaceId, projectId: In(projectIds) },
            order: { createdAt: 'DESC' },
          })
        : [];
      const latest = new Map<string, PrjStatusUpdateRecord>();
      for (const update of updates) {
        if (!latest.has(update.projectId)) latest.set(update.projectId, update);
      }
      const health = { on_track: 0, at_risk: 0, off_track: 0, unknown: 0 };
      for (const project of projects) {
        const update = latest.get(project.id);
        if (!update) health.unknown += 1;
        else health[update.health] += 1;
      }
      const invoiceReady = await this.invoiceReadyRows(tx, workspaceId, projects);
      const leaveConflicts = await this.leaveConflictRows(tx, workspaceId, tasks);
      const staffing = await this.capacityRows(tx, workspaceId);
      const alerts = await tx.em.find(PrjWorkAlertRecord, {
        where: { workspaceId },
        order: { createdAt: 'DESC' },
        take: 12,
      });
      return {
        projects: projects.length,
        overdue: overdue.length,
        openRaid: openRaid.length,
        criticalRaid: openRaid.filter((row) => row.severity === 'critical' || row.severity === 'high').length,
        health,
        invoiceReady: invoiceReady.slice(0, 8),
        leaveConflicts: leaveConflicts.slice(0, 8),
        availablePeople: staffing.filter((row) => row.loadPercent < 80).slice(0, 8),
        latestUpdates: [...latest.values()].slice(0, 8).map((row) => ({
          projectId: row.projectId,
          projectName: projects.find((project) => project.id === row.projectId)?.name ?? '',
          health: row.health,
          summary: row.summary,
          createdAt: row.createdAt,
        })),
        alerts,
      };
    });
  }

  promiseCheck(actor: Actor, workspaceId: string, projectId: string, taskId: string, dueOn?: string | null) {
    return this.orm.read(async (tx) => {
      const task = await this.requireTask(tx, actor, workspaceId, projectId, taskId);
      const due = dueOn ?? task.dueOn;
      const warning = await this.leaveWarning(tx, workspaceId, task, due);
      if (!due) return warning;
      const promised = await this.nextOpenDay(tx, workspaceId, warning?.suggestedDueOn ?? due);
      if (!warning && promised === due) return null;
      return {
        onLeave: warning?.onLeave ?? false,
        holiday: promised !== due,
        leaveStart: warning?.leaveStart ?? null,
        leaveEnd: warning?.leaveEnd ?? null,
        suggestedDueOn: promised,
      };
    });
  }

  async applyPromise(tx: OrmTx, workspaceId: string, task: ProjectTaskRecord) {
    const warning = await this.leaveWarning(tx, workspaceId, task, task.dueOn);
    const base = warning?.suggestedDueOn ?? task.dueOn;
    task.promiseOn = base ? await this.nextOpenDay(tx, workspaceId, base) : task.dueOn;
    if (warning) {
      await this.recordAlert(tx, {
        workspaceId,
        kind: 'leave_conflict',
        dedupeKey: `leave:${task.id}:${task.dueOn}`,
        title: `${task.name} lands on approved leave`,
        body: `Suggested promise date is ${warning.suggestedDueOn}.`,
        projectId: task.projectId,
        taskId: task.id,
      });
    }
    return warning;
  }

  listGuests(actor: Actor, workspaceId: string, projectId: string, query: WorkListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const items = await tx.em.find(PrjGuestInviteRecord, {
        where: { workspaceId, projectId },
        order: { createdAt: 'DESC' },
      });
      return pageItems(
        items.map((row) => ({
          id: row.id,
          email: row.email,
          role: row.role,
          status: row.status,
          href: row.status === 'pending' ? `/guest/${row.token}` : null,
          expiresAt: row.expiresAt,
          createdAt: row.createdAt,
        })),
        query,
      );
    });
  }

  inviteGuest(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: { email: string; role?: 'member' | 'viewer' },
  ) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const email = input.email.trim().toLowerCase();
      const existing = await tx.em
        .createQueryBuilder(PrjGuestInviteRecord, 'g')
        .where('g.projectId = :projectId AND lower(g.email) = :email AND g.status = :status', {
          projectId,
          email,
          status: 'pending',
        })
        .getOne();
      if (existing) throw new ConflictError('GUEST_INVITE_EXISTS', 'That guest already has a pending invite');
      const user = await tx.em
        .createQueryBuilder(UserRecord, 'u')
        .where('lower(u.email) = :email AND u.deletedAt IS NULL', { email })
        .getOne();
      const row = tx.em.create(PrjGuestInviteRecord, {
        id: randomUUID(),
        workspaceId,
        projectId,
        email,
        role: input.role ?? 'viewer',
        token: randomBytes(24).toString('hex'),
        status: 'pending',
        userId: user?.id ?? null,
        invitedBy: actor.userId,
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        acceptedAt: null,
        createdAt: new Date(),
      });
      if (user) {
        await this.admitGuest(tx, row, user);
        row.status = 'accepted';
        row.acceptedAt = new Date();
        row.userId = user.id;
      }
      await tx.em.save(row);
      if (user) {
        await this.notifications.emit(tx.sql, {
          workspaceId,
          event: 'project_invite',
          userId: user.id,
          title: 'You were added as a project guest',
          body: 'Open the project to collaborate on the invited work.',
          actorId: actor.userId,
          actionUrl: `/work/projects/${projectId}`,
        });
      }
      return {
        id: row.id,
        email: row.email,
        role: row.role,
        status: row.status,
        href: row.status === 'pending' ? `/guest/${row.token}` : null,
        joined: row.status === 'accepted',
      };
    });
  }

  revokeGuest(actor: Actor, workspaceId: string, projectId: string, inviteId: string) {
    return this.orm.run(async (tx) => {
      await this.visibleProject(tx, actor, workspaceId, projectId);
      const row = await tx.em.findOne(PrjGuestInviteRecord, { where: { id: inviteId, workspaceId, projectId } });
      if (!row) throw new NotFoundError('Guest invite', inviteId);
      row.status = 'revoked';
      await tx.em.save(row);
    });
  }

  publicGuest(token: string) {
    return this.orm.read(async (tx) => {
      const row = await this.liveInvite(tx, token);
      const project = await tx.em.findOne(ProjectRecord, { where: { id: row.projectId, deletedAt: IsNull() } });
      if (!project) throw new NotFoundError('Guest invite');
      return {
        email: row.email,
        role: row.role,
        projectName: project.name,
        needsAccount: row.userId === null,
        expiresAt: row.expiresAt,
      };
    });
  }

  acceptGuest(
    token: string,
    input: { firstName?: string; lastName?: string; password?: string },
    actor?: Actor,
  ) {
    return this.orm.run(async (tx) => {
      const row = await this.liveInvite(tx, token);
      let user =
        (row.userId ? await tx.em.findOne(UserRecord, { where: { id: row.userId, deletedAt: IsNull() } }) : null) ??
        (await tx.em
          .createQueryBuilder(UserRecord, 'u')
          .where('lower(u.email) = :email AND u.deletedAt IS NULL', { email: row.email })
          .getOne());
      if (!user) {
        if (!input.firstName || !input.lastName || !input.password) {
          throw new ValidationError({ password: 'Create a name and password to join as a guest' });
        }
        if (input.password.length < 10) throw new ValidationError({ password: 'Use at least 10 characters' });
        const workspace = await tx.em.findOne(WorkspaceRecord, { where: { id: row.workspaceId } });
        const now = new Date();
        user = tx.em.create(UserRecord, {
          id: randomUUID(),
          email: row.email,
          passwordHash: await this.hasher.hash(input.password),
          firstName: input.firstName,
          lastName: input.lastName,
          phone: null,
          emailVerifiedAt: now,
          failedLoginCount: 0,
          lockedUntil: null,
          lastLoginAt: null,
          passwordChangedAt: now,
          timezone: 'UTC',
          locale: 'en',
          organizationId: workspace?.organizationId ?? null,
          lastWorkspaceId: row.workspaceId,
          isPlatformOwner: false,
          mustChangePassword: false,
          loginEnabled: true,
          version: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        });
        await tx.em.save(user);
      } else if (actor && actor.userId !== user.id) {
        throw new ValidationError({ email: 'Sign in with the invited email to accept this guest invite' });
      }
      await this.admitGuest(tx, row, user);
      row.status = 'accepted';
      row.userId = user.id;
      row.acceptedAt = new Date();
      await tx.em.save(row);
      return { projectId: row.projectId, workspaceId: row.workspaceId, email: user.email };
    });
  }

  staffingForDeal(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.workspaceVisible(tx, actor, workspaceId);
      return { items: await this.capacityRows(tx, workspaceId) };
    });
  }

  async staffOnboarding(tx: OrmTx, workspaceId: string, projectId: string, actorUserId: string) {
    const people = (await this.capacityRows(tx, workspaceId)).filter((row) => row.userId !== actorUserId && row.loadPercent < 90);
    const picked = people.slice(0, 2);
    for (const person of picked) {
      const existing = await tx.em.findOne(ProjectMemberRecord, { where: { projectId, userId: person.userId } });
      if (!existing) {
        await tx.em.save(tx.em.create(ProjectMemberRecord, { projectId, userId: person.userId, role: 'member' }));
      }
    }
    if (picked[0]) {
      const tasks = await tx.em.find(ProjectTaskRecord, {
        where: { projectId, deletedAt: IsNull() },
        order: { createdAt: 'ASC' },
      });
      if (tasks[0]) {
        tasks[0].assigneeId = picked[0].userId;
        tasks[0].assignedBy = actorUserId;
        await tx.em.save(tasks[0]);
      }
    }
    return picked;
  }

  runScheduledPmo() {
    return this.orm.run(async (tx) => {
      const workspaces = await tx.em.find(WorkspaceRecord, { where: { deletedAt: IsNull() } });
      let alerts = 0;
      for (const workspace of workspaces) {
        alerts += await this.tickWorkspace(tx, workspace.id);
      }
      return { workspaces: workspaces.length, alerts };
    });
  }

  latestPortalBits(tx: OrmTx, projectId: string) {
    return Promise.all([
      tx.em.find(PrjStatusUpdateRecord, { where: { projectId }, order: { createdAt: 'DESC' }, take: 1 }),
      tx.em.find(PrjRaidItemRecord, {
        where: { projectId, deletedAt: IsNull() },
        order: { updatedAt: 'DESC' },
        take: 12,
      }),
    ]).then(([updates, raid]) => ({
      statusUpdate: updates[0]
        ? { health: updates[0].health, summary: updates[0].summary, createdAt: updates[0].createdAt }
        : null,
      risks: raid
        .filter((row) => row.status !== 'closed' && (row.kind === 'risk' || row.kind === 'issue'))
        .slice(0, 6)
        .map((row) => ({ title: row.title, kind: row.kind, severity: row.severity })),
    }));
  }

  private async tickWorkspace(tx: OrmTx, workspaceId: string) {
    const rules = await tx.em.findOne(PrjWorkRuleRecord, { where: { workspaceId } });
    const overdueAlerts = rules?.overdueAlerts ?? true;
    const sprintClose = rules?.sprintClose ?? true;
    const invoiceReady = rules?.invoiceReady ?? true;
    const healthFromSlip = rules?.healthFromSlip ?? true;
    const today = new Date().toISOString().slice(0, 10);
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const projectIds = projects.map((row) => row.id);
    const tasks = projectIds.length
      ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projectIds), deletedAt: IsNull() } })
      : [];
    let created = 0;

    if (overdueAlerts) {
      for (const task of tasks.filter((row) => row.completedAt === null && row.dueOn && row.dueOn < today)) {
        const inserted = await this.recordAlert(tx, {
          workspaceId,
          kind: 'overdue',
          dedupeKey: `overdue:${task.id}:${today}`,
          title: `${task.name} is overdue`,
          body: `Due ${task.dueOn}.`,
          projectId: task.projectId,
          taskId: task.id,
        });
        if (inserted) created += 1;
      }
    }

    if (healthFromSlip) {
      const atRiskId = await this.healthOptionId(tx, 'at_risk');
      for (const project of projects) {
        const slips = tasks.filter(
          (task) => task.projectId === project.id && task.completedAt === null && task.dueOn && task.dueOn < today,
        );
        if (slips.length >= 2 && atRiskId && project.healthId !== atRiskId) {
          project.healthId = atRiskId;
          project.updatedAt = new Date();
          await tx.em.save(project);
          if (
            await this.recordAlert(tx, {
              workspaceId,
              kind: 'health_slip',
              dedupeKey: `health:${project.id}:${today}`,
              title: `${project.name} moved to at risk`,
              body: `${slips.length} open tasks are overdue.`,
              projectId: project.id,
              taskId: null,
            })
          ) {
            created += 1;
          }
        }
      }
    }

    if (sprintClose) {
      const sprints = await tx.em.find(PrjSprintRecord, {
        where: { workspaceId, status: 'active', deletedAt: IsNull() },
      });
      for (const sprint of sprints.filter((row) => row.endOn && row.endOn < today)) {
        sprint.status = 'completed';
        await tx.em.save(sprint);
        const project = projects.find((row) => row.id === sprint.projectId);
        if (
          await this.recordAlert(tx, {
            workspaceId,
            kind: 'sprint_ended',
            dedupeKey: `sprint:${sprint.id}`,
            title: `${sprint.name} closed`,
            body: 'The sprint end date passed, so Holqen closed it.',
            projectId: sprint.projectId,
            taskId: null,
          })
        ) {
          created += 1;
          if (project) {
            await this.notifications.emit(tx.sql, {
              workspaceId,
              event: 'task_assigned',
              userId: project.ownerUserId,
              title: `${sprint.name} closed`,
              body: 'Review leftover sprint work on the backlog.',
              actionUrl: `/work/sprints/${sprint.id}`,
            });
          }
        }
      }
    }

    if (invoiceReady) {
      for (const row of await this.invoiceReadyRows(tx, workspaceId, projects)) {
        if (
          await this.recordAlert(tx, {
            workspaceId,
            kind: 'invoice_ready',
            dedupeKey: `invoice:${row.projectId}`,
            title: `${row.projectName} is ready to invoice`,
            body: `${row.billableMinutes} billable minutes are waiting.`,
            projectId: row.projectId,
            taskId: null,
          })
        ) {
          created += 1;
        }
      }
    }

    return created;
  }

  private async invoiceReadyRows(tx: OrmTx, workspaceId: string, projects: ProjectRecord[]) {
    const entries = await tx.em.find(PeoTimesheetEntryRecord, { where: { workspaceId, billable: true } });
    const invoices = await tx.em.find(CrmInvoiceRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const deals = await tx.em.find(CrmDealRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const invoicedProjects = new Set(
      deals.filter((deal) => deal.onboardingProjectId && invoices.some((invoice) => invoice.dealId === deal.id)).map(
        (deal) => deal.onboardingProjectId as string,
      ),
    );
    return projects
      .map((project) => {
        const billableMinutes = entries
          .filter((entry) => entry.projectId === project.id)
          .reduce((sum, entry) => sum + entry.minutes, 0);
        return { projectId: project.id, projectName: project.name, billableMinutes };
      })
      .filter((row) => row.billableMinutes > 0 && !invoicedProjects.has(row.projectId));
  }

  private async leaveConflictRows(tx: OrmTx, workspaceId: string, tasks: ProjectTaskRecord[]) {
    const rows = [];
    for (const task of tasks.filter((item) => item.completedAt === null && item.dueOn && item.assigneeId)) {
      const warning = await this.leaveWarning(tx, workspaceId, task, task.dueOn);
      if (warning?.onLeave) {
        rows.push({
          taskId: task.id,
          projectId: task.projectId,
          name: task.name,
          dueOn: task.dueOn,
          suggestedDueOn: warning.suggestedDueOn,
        });
      }
    }
    return rows;
  }

  private async leaveWarning(tx: OrmTx, workspaceId: string, task: ProjectTaskRecord, dueOn: string | null) {
    if (!dueOn || !task.assigneeId) return null;
    const employee = await tx.em.findOne(PeoEmployeeRecord, {
      where: { workspaceId, userId: task.assigneeId, deletedAt: IsNull() },
    });
    if (!employee) return null;
    const leave = await tx.em
      .createQueryBuilder(PeoLeaveRequestRecord, 'l')
      .where('l.workspaceId = :workspaceId AND l.employeeId = :employeeId AND l.status = :status', {
        workspaceId,
        employeeId: employee.id,
        status: 'approved',
      })
      .andWhere('l.startDate <= :dueOn AND l.endDate >= :dueOn', { dueOn })
      .getOne();
    const start = leave ? nextWorkday(leave.endDate) : dueOn;
    const suggestedDueOn = await this.nextOpenDay(tx, workspaceId, start);
    if (!leave && suggestedDueOn === dueOn) return null;
    return {
      onLeave: Boolean(leave),
      holiday: suggestedDueOn !== start || (!leave && suggestedDueOn !== dueOn),
      leaveStart: leave?.startDate ?? null,
      leaveEnd: leave?.endDate ?? null,
      suggestedDueOn,
    };
  }

  private async nextOpenDay(tx: OrmTx, workspaceId: string, iso: string) {
    const holidays = await tx.em.find(PrjHolidayRecord, { where: { workspaceId } });
    const closed = new Set(holidays.map((row) => row.holidayOn));
    let cursor = iso;
    const date = new Date(`${cursor}T00:00:00Z`);
    while (date.getUTCDay() === 0 || date.getUTCDay() === 6 || closed.has(cursor)) {
      date.setUTCDate(date.getUTCDate() + 1);
      cursor = date.toISOString().slice(0, 10);
    }
    return cursor;
  }

  private async capacityRows(tx: OrmTx, workspaceId: string) {
    const members = await tx.em.find(MemberRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const userIds = members.filter((row) => row.seatType !== 'external').map((row) => row.userId);
    const users = userIds.length ? await tx.em.find(UserRecord, { where: { id: In(userIds), deletedAt: IsNull() } }) : [];
    const projects = await tx.em.find(ProjectRecord, { where: { workspaceId, deletedAt: IsNull() } });
    const tasks = projects.length
      ? await tx.em.find(ProjectTaskRecord, { where: { projectId: In(projects.map((row) => row.id)), deletedAt: IsNull() } })
      : [];
    const open = tasks.filter((task) => task.completedAt === null);
    const employees = userIds.length
      ? await tx.em.find(PeoEmployeeRecord, { where: { workspaceId, userId: In(userIds), deletedAt: IsNull() } })
      : [];
    const weekStart = startOfWeek(new Date());
    const weekEnd = addDays(weekStart, 6);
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
    return users
      .map((user) => {
        const owned = open.filter((task) => task.assigneeId === user.id);
        const employee = employees.find((row) => row.userId === user.id);
        const leaveDays = employee
          ? leave
              .filter((row) => row.employeeId === employee.id)
              .reduce((sum, row) => sum + overlapDays(row.startDate, row.endDate, isoDate(weekStart), isoDate(weekEnd)), 0)
          : 0;
        const capacityMinutes = Math.max(0, 5 - leaveDays) * 8 * 60;
        const assignedMinutes = owned.reduce((sum, task) => sum + (task.estimateMinutes ?? 60), 0);
        return {
          userId: user.id,
          name: `${user.firstName} ${user.lastName}`.trim(),
          openTasks: owned.length,
          leaveDays,
          capacityMinutes,
          loadPercent: capacityMinutes ? Math.round((assignedMinutes / capacityMinutes) * 100) : 100,
        };
      })
      .sort((a, b) => a.loadPercent - b.loadPercent);
  }

  private async admitGuest(tx: OrmTx, invite: PrjGuestInviteRecord, user: UserRecord) {
    const workspace = await tx.em.findOne(WorkspaceRecord, { where: { id: invite.workspaceId } });
    if (workspace?.organizationId && !user.organizationId) {
      user.organizationId = workspace.organizationId;
      user.lastWorkspaceId = invite.workspaceId;
      user.updatedAt = new Date();
      await tx.em.save(user);
    }
    const member = await tx.em.findOne(MemberRecord, {
      where: { workspaceId: invite.workspaceId, userId: user.id, deletedAt: IsNull() },
    });
    if (!member) {
      const now = new Date();
      await tx.em.save(
        tx.em.create(MemberRecord, {
          id: randomUUID(),
          workspaceId: invite.workspaceId,
          userId: user.id,
          role: 'member',
          seatType: 'external',
          version: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
      );
    }
    const guestRole = await tx.em.findOne(RoleRecord, { where: { slug: 'guest', deletedAt: IsNull() } });
    if (guestRole) {
      const granted = await tx.em.findOne(UserRoleRecord, { where: { userId: user.id, roleId: guestRole.id } });
      const anyRole = await tx.em.findOne(UserRoleRecord, { where: { userId: user.id } });
      if (!granted && !anyRole) {
        await tx.em.save(tx.em.create(UserRoleRecord, { userId: user.id, roleId: guestRole.id, grantedAt: new Date() }));
      }
    }
    const projectMember = await tx.em.findOne(ProjectMemberRecord, {
      where: { projectId: invite.projectId, userId: user.id },
    });
    if (!projectMember) {
      await tx.em.save(
        tx.em.create(ProjectMemberRecord, { projectId: invite.projectId, userId: user.id, role: invite.role }),
      );
    }
  }

  private async liveInvite(tx: OrmTx, token: string) {
    const row = await tx.em.findOne(PrjGuestInviteRecord, { where: { token } });
    if (!row || row.status !== 'pending' || row.expiresAt.getTime() < Date.now()) {
      throw new NotFoundError('Guest invite');
    }
    return row;
  }

  private async ensureRules(tx: OrmTx, workspaceId: string, userId: string) {
    let row = await tx.em.findOne(PrjWorkRuleRecord, { where: { workspaceId } });
    if (!row) {
      row = tx.em.create(PrjWorkRuleRecord, {
        workspaceId,
        overdueAlerts: true,
        sprintClose: true,
        invoiceReady: true,
        healthFromSlip: true,
        staleUpdates: true,
        escalateRaid: true,
        staleDays: 7,
        updatedBy: userId,
        updatedAt: new Date(),
      });
      await tx.em.save(row);
    }
    return row;
  }

  private async recordAlert(
    tx: OrmTx,
    input: {
      workspaceId: string;
      kind: PrjWorkAlertRecord['kind'];
      dedupeKey: string;
      title: string;
      body: string;
      projectId: string | null;
      taskId: string | null;
    },
  ) {
    const existing = await tx.em.findOne(PrjWorkAlertRecord, {
      where: { workspaceId: input.workspaceId, dedupeKey: input.dedupeKey },
    });
    if (existing) return false;
    await tx.em.save(
      tx.em.create(PrjWorkAlertRecord, {
        id: randomUUID(),
        ...input,
        createdAt: new Date(),
      }),
    );
    return true;
  }

  private raidView(row: PrjRaidItemRecord) {
    return {
      id: row.id,
      projectId: row.projectId,
      kind: row.kind,
      title: row.title,
      detail: row.detail,
      status: row.status,
      severity: row.severity,
      probability: row.probability,
      impact: row.impact,
      score: row.probability * row.impact,
      responseStrategy: row.responseStrategy,
      residualProbability: row.residualProbability,
      residualImpact: row.residualImpact,
      residualScore:
        row.residualProbability && row.residualImpact ? row.residualProbability * row.residualImpact : null,
      responseNote: row.responseNote,
      slaDueOn: row.slaDueOn,
      ownerUserId: row.ownerUserId,
      dueOn: row.dueOn,
      linkedTaskId: row.linkedTaskId,
      linkedDealId: row.linkedDealId,
      updatedAt: row.updatedAt,
    };
  }

  private rulesView(row: PrjWorkRuleRecord) {
    return {
      overdueAlerts: row.overdueAlerts,
      sprintClose: row.sprintClose,
      invoiceReady: row.invoiceReady,
      healthFromSlip: row.healthFromSlip,
      staleUpdates: row.staleUpdates,
      escalateRaid: row.escalateRaid,
      staleDays: row.staleDays,
    };
  }

  private async healthOptionId(tx: OrmTx, code: string) {
    const options = await tx.em.find(CfgOptionRecord, { where: { kind: 'health', code } });
    return options.find((row) => row.organizationId === null)?.id ?? options[0]?.id ?? null;
  }

  private async userNameMap(tx: OrmTx, userIds: string[]) {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return new Map<string, string>();
    const users = await tx.em.find(UserRecord, { where: { id: In(unique) } });
    return new Map(users.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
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

function severityFromScore(probability: number, impact: number): PrjRaidItemRecord['severity'] {
  const score = probability * impact;
  if (score >= 17) return 'critical';
  if (score >= 10) return 'high';
  if (score >= 5) return 'medium';
  return 'low';
}

function nextWorkday(iso: string) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function startOfWeek(value: Date) {
  const date = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - day + 1);
  return date;
}

function addDays(value: Date, days: number) {
  const date = new Date(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

function isoDate(value: Date) {
  return value.toISOString().slice(0, 10);
}

function overlapDays(start: string, end: string, rangeStart: string, rangeEnd: string) {
  const from = start > rangeStart ? start : rangeStart;
  const to = end < rangeEnd ? end : rangeEnd;
  if (from > to) return 0;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
}
