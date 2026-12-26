import { randomUUID } from 'node:crypto';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type {
  CreateProjectBody,
  InviteProjectMembersBody,
  ReplacePinsBody,
  UpdateProjectBody,
} from '../dtos/project.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { OptionService } from './option.service.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import {
  ProjectRepository,
  type InvitationRow,
  type MemberRow,
  type NotificationRow,
  type PersonRow,
  type ProjectRow,
  type BoardCardRow,
} from '../repositories/project.repository.js';
import { WorkspaceOverviewRepository } from '../repositories/workspace-overview.repository.js';
import { WorkspaceSearchRepository } from '../repositories/workspace-search.repository.js';
import { UserPinRepository } from '../repositories/user-pin.repository.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export type DecisionResult = {
  changed: boolean;
  status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  projectName: string;
  workspaceName: string;
  workspaceId: string;
  projectId: string;
};

type OutboundInvite = {
  to: string;
  firstName: string;
  token: string;
  role: string;
  project: ProjectRow;
};

export class ProjectService {
  private readonly projects = new ProjectRepository();
  private readonly overviewRows = new WorkspaceOverviewRepository();
  private readonly searchRows = new WorkspaceSearchRepository();
  private readonly pinRows = new UserPinRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly mailer: Mailer,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly options: OptionService,
  ) {}

  async workspaceInvitations(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const found = await this.projects.listWorkspaceInvitations(tx, workspaceId, actor.userId, access.seeAll, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async list(actor: Actor, workspaceId: string, page: PageQuery, q?: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const found = await this.projects.listVisible(tx, workspaceId, actor.userId, access.seeAll, page, q);
      return pageOf(found.items, found.total, page);
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateProjectBody): Promise<ProjectRow> {
    return this.sql.run(async (tx) => {
      await this.access(tx, actor, workspaceId);
      const code = await this.allocateCode(tx, workspaceId, input.name, input.code);
      await this.options.requireOption(tx, actor, input.statusId, 'status');
      await this.options.requireOption(tx, actor, input.priorityId, 'priority');
      await this.options.requireOption(tx, actor, input.healthId, 'health');
      await this.options.requireOption(tx, actor, input.currencyId, 'currency');
      if (input.departmentId) {
        await this.options.requireOption(tx, actor, input.departmentId, 'department');
      }
      const id = randomUUID();
      await this.projects.insertProject(tx, {
        id,
        workspaceId,
        name: input.name,
        code,
        description: blankToNull(input.description),
        statusId: input.statusId,
        priorityId: input.priorityId,
        healthId: input.healthId,
        startOn: input.startOn ?? null,
        dueOn: input.dueOn ?? null,
        color: blankToNull(input.color),
        departmentId: input.departmentId ?? null,
        budgetAmount: input.budgetAmount ?? null,
        currencyId: input.currencyId,
        ownerUserId: actor.userId,
        createdBy: actor.userId,
      });
      await this.projects.insertMember(tx, id, actor.userId, 'owner');
      const created = await this.projects.findInWorkspace(tx, workspaceId, id);
      if (created === null) {
        throw new NotFoundError('Project', id);
      }
      return created;
    });
  }

  async get(
    actor: Actor,
    workspaceId: string,
    projectId: string,
  ): Promise<{ project: ProjectRow; members: MemberRow[] }> {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const project = await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      const members = (await this.projects.listMembers(tx, project.id)).items;
      return { project, members };
    });
  }

  async update(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: UpdateProjectBody,
  ): Promise<ProjectRow> {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const current = await this.visibleProject(
        tx,
        access.seeAll,
        actor.userId,
        workspaceId,
        projectId,
      );
      const budget =
        input.budgetAmount !== undefined
          ? input.budgetAmount
          : current.budgetAmount === null
            ? null
            : Number(current.budgetAmount);
      const statusId = input.statusId ?? current.statusId;
      const priorityId = input.priorityId ?? current.priorityId;
      const healthId = input.healthId ?? current.healthId;
      const currencyId = input.currencyId ?? current.currencyId;
      const departmentId =
        input.departmentId !== undefined ? input.departmentId : current.departmentId;
      if (input.statusId) {
        await this.options.requireOption(tx, actor, input.statusId, 'status');
      }
      if (input.priorityId) {
        await this.options.requireOption(tx, actor, input.priorityId, 'priority');
      }
      if (input.healthId) {
        await this.options.requireOption(tx, actor, input.healthId, 'health');
      }
      if (input.currencyId) {
        await this.options.requireOption(tx, actor, input.currencyId, 'currency');
      }
      if (departmentId) {
        await this.options.requireOption(tx, actor, departmentId, 'department');
      }
      const updated = await this.projects.updateProject(tx, workspaceId, projectId, {
        name: input.name ?? current.name,
        description:
          input.description !== undefined ? blankToNull(input.description ?? undefined) : current.description,
        statusId,
        priorityId,
        healthId,
        startOn: input.startOn !== undefined ? input.startOn : current.startOn,
        dueOn: input.dueOn !== undefined ? input.dueOn : current.dueOn,
        color: input.color !== undefined ? blankToNull(input.color ?? undefined) : current.color,
        departmentId,
        budgetAmount: budget,
        currencyId,
      });
      if (!updated) {
        throw new NotFoundError('Project', projectId);
      }
      const project = await this.projects.findInWorkspace(tx, workspaceId, projectId);
      if (project === null) {
        throw new NotFoundError('Project', projectId);
      }
      return project;
    });
  }

  async archive(actor: Actor, workspaceId: string, projectId: string): Promise<void> {
    const removed = await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      return this.projects.archiveProject(tx, workspaceId, projectId);
    });
    if (!removed) {
      throw new NotFoundError('Project', projectId);
    }
  }

  async members(actor: Actor, workspaceId: string, projectId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      const found = await this.projects.listMembers(tx, projectId, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async teams(actor: Actor, workspaceId: string, projectId: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      return { items: await this.projects.linkedTeams(tx, projectId) };
    });
  }

  async invitations(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    page: PageQuery,
    status?: string,
  ) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      const found = await this.projects.listInvitations(tx, projectId, page, status);
      return pageOf(found.items, found.total, page);
    });
  }

  async activity(actor: Actor, workspaceId: string, projectId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      const found = await this.projects.listActivity(tx, projectId, page);
      return pageOf(
        found.items.map((row) => ({
          ...row,
          at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
        })),
        found.total,
        page,
      );
    });
  }

  async board(
    actor: Actor,
    workspaceId: string,
    scope: 'projects' | 'tasks' | 'subtasks',
    projectId: string | null,
    taskId: string | null,
  ): Promise<BoardCardRow[]> {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      return this.projects.listBoard(
        tx,
        workspaceId,
        actor.userId,
        access.seeAll,
        scope,
        projectId,
        taskId,
      );
    });
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const { seeAll } = await this.access(tx, actor, workspaceId);
      const scope = [tx, workspaceId, actor.userId, seeAll] as const;
      const totals = await this.overviewRows.totals(...scope);
      const me = await this.overviewRows.me(...scope);
      const attention = await this.overviewRows.attention(...scope);
      const week = await this.overviewRows.week(...scope);
      const daily = await this.overviewRows.daily(...scope, 84);
      const priorities = await this.overviewRows.priorities(...scope);
      const types = await this.overviewRows.types(...scope);
      const workload = await this.overviewRows.workload(...scope);
      const projects = await this.overviewRows.projects(...scope);
      const events = await this.overviewRows.events(tx, workspaceId, actor.userId);
      const docs = await this.overviewRows.docs(tx, workspaceId);
      const teams = await this.overviewRows.teams(tx, workspaceId);
      const activity = await this.overviewRows.activity(tx, workspaceId);
      const crm = seeAll
        ? {
            ...(await this.overviewRows.crm(tx, workspaceId)),
            stages: await this.overviewRows.stages(tx, workspaceId),
          }
        : null;
      const people = seeAll ? await this.overviewRows.people(tx, workspaceId) : null;
      return {
        generatedAt: new Date().toISOString(),
        totals,
        me,
        attention,
        week,
        daily,
        priorities,
        types,
        workload,
        projects,
        events: events.map((event) => ({
          ...event,
          startsAt: iso(event.startsAt),
          endsAt: iso(event.endsAt),
        })),
        docs: docs.map((doc) => ({ ...doc, updatedAt: iso(doc.updatedAt) })),
        teams,
        activity: activity.map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
        crm,
        people,
      };
    });
  }

  async search(actor: Actor, workspaceId: string, query: string) {
    const term = query.trim().slice(0, 80);
    if (term.length < 2) return { query: term, hits: [] };
    return this.sql.read(async (tx) => {
      const { seeAll } = await this.access(tx, actor, workspaceId);
      const hits = await this.searchRows.search(tx, workspaceId, actor.userId, seeAll, term);
      return { query: term, hits };
    });
  }

  async pins(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access(tx, actor, workspaceId);
      return { pins: await this.pinRows.list(tx, actor.userId, workspaceId) };
    });
  }

  async replacePins(actor: Actor, workspaceId: string, input: ReplacePinsBody) {
    const prefix = `/w/${workspaceId}/`;
    const seen = new Set<string>();
    const pins = input.pins
      .filter((pin) => pin.href.includes(prefix) && !seen.has(pin.href) && seen.add(pin.href))
      .map((pin) => ({ href: pin.href, label: pin.label, hint: pin.hint?.length ? pin.hint : null }));
    return this.sql.run(async (tx) => {
      await this.access(tx, actor, workspaceId);
      await this.pinRows.replace(tx, actor.userId, workspaceId, pins);
      return { pins };
    });
  }

  async revokeInvitation(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    invitationId: string,
  ): Promise<void> {
    const revoked = await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      await this.assertCanInvite(tx, access.seeAll, actor.userId, projectId);
      return this.projects.revokeIfPending(tx, projectId, invitationId);
    });
    if (!revoked) {
      throw new ConflictError('INVITATION_CLOSED', 'That invitation is no longer pending');
    }
  }

  async candidates(actor: Actor, workspaceId: string, projectId: string): Promise<PersonRow[]> {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      await this.assertCanInvite(tx, access.seeAll, actor.userId, projectId);
      return this.projects.listCandidates(tx, workspaceId, projectId);
    });
  }

  async invite(
    actor: Actor,
    workspaceId: string,
    projectId: string,
    input: InviteProjectMembersBody,
  ): Promise<{
    invited: { userId: string; invitationId: string }[];
    skipped: { userId: string; reason: string }[];
  }> {
    const outcome = await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const project = await this.visibleProject(tx, access.seeAll, actor.userId, workspaceId, projectId);
      await this.assertCanInvite(tx, access.seeAll, actor.userId, projectId);
      const inviter = await this.projects.findUser(tx, actor.userId);
      const inviterName = inviter === null ? 'A teammate' : displayName(inviter);
      const invited: { userId: string; invitationId: string }[] = [];
      const skipped: { userId: string; reason: string }[] = [];
      const mail: OutboundInvite[] = [];
      const seen = new Set<string>();

      for (const userId of input.userIds) {
        if (seen.has(userId)) {
          continue;
        }
        seen.add(userId);

        const person = await this.projects.workspaceMember(tx, workspaceId, userId);
        if (person === null) {
          skipped.push({ userId, reason: 'not_in_workspace' });
          continue;
        }
        if (await this.projects.isProjectMember(tx, projectId, userId)) {
          skipped.push({ userId, reason: 'already_member' });
          continue;
        }
        if (await this.projects.pendingInvite(tx, projectId, userId)) {
          skipped.push({ userId, reason: 'already_invited' });
          continue;
        }

        const invitationId = randomUUID();
        const token = randomToken();
        const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
        await this.projects.insertInvitation(tx, {
          id: invitationId,
          projectId,
          workspaceId,
          userId,
          invitedBy: actor.userId,
          role: input.role,
          tokenHash: hashToken(token),
          expiresAt,
        });
        await this.projects.insertNotification(tx, {
          id: randomUUID(),
          userId,
          invitationId,
          title: `Invitation to ${project.name}`,
          body: `${inviterName} invited you to ${project.name} in ${project.workspaceName}.`,
        });
        invited.push({ userId, invitationId });
        mail.push({
          to: person.email,
          firstName: person.firstName,
          token,
          role: input.role,
          project,
        });
      }

      return { invited, skipped, mail };
    });

    for (const message of outcome.mail) {
      try {
        await this.mailer.send({
          to: message.to,
          subject: `Invitation to ${message.project.name}`,
          text: this.invitationText(message),
        });
      } catch (error) {
        this.logger.warn(
          { err: error, to: message.to, projectId },
          'Project invitation email failed',
        );
      }
    }

    return { invited: outcome.invited, skipped: outcome.skipped };
  }

  async notifications(actor: Actor, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const found = await this.projects.listNotifications(tx, actor.userId, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async markRead(actor: Actor, notificationId: string): Promise<void> {
    const updated = await this.sql.run((tx) =>
      this.projects.markNotificationRead(tx, actor.userId, notificationId),
    );
    if (!updated) {
      throw new NotFoundError('Notification', notificationId);
    }
  }

  async respondInApp(
    actor: Actor,
    invitationId: string,
    decision: 'accept' | 'decline',
  ): Promise<DecisionResult> {
    return this.sql.run(async (tx) => {
      const invitation = await this.projects.findInvitationForUser(tx, invitationId, actor.userId);
      if (invitation === null) {
        throw new NotFoundError('Invitation', invitationId);
      }
      return this.decide(tx, invitation, decision);
    });
  }

  async preview(token: string): Promise<InvitationView> {
    return this.sql.read(async (tx) => {
      const invitation = await this.projects.findInvitationByToken(tx, hashToken(token));
      if (invitation === null) {
        throw new NotFoundError('Invitation');
      }
      return toView(invitation);
    });
  }

  async respondByToken(token: string, decision: 'accept' | 'decline'): Promise<DecisionResult> {
    return this.sql.run(async (tx) => {
      const invitation = await this.projects.findInvitationByToken(tx, hashToken(token));
      if (invitation === null) {
        throw new NotFoundError('Invitation');
      }
      return this.decide(tx, invitation, decision);
    });
  }

  private async decide(
    tx: SqlExecutor,
    invitation: InvitationRow,
    decision: 'accept' | 'decline',
  ): Promise<DecisionResult> {
    const current = displayedStatus(invitation);
    if (current !== 'pending') {
      return unchanged(invitation, current);
    }

    const status = decision === 'accept' ? 'accepted' : 'declined';
    const updated = await this.projects.decideIfPending(tx, invitation.id, status);
    if (updated === null) {
      const latest =
        (await this.projects.findInvitationForUser(tx, invitation.id, invitation.userId)) ??
        invitation;
      return unchanged(latest, displayedStatus(latest));
    }

    if (status === 'accepted') {
      await this.projects.insertMember(tx, updated.projectId, updated.userId, updated.role);
    }

    return {
      changed: true,
      status,
      projectName: updated.projectName,
      workspaceName: updated.workspaceName,
      workspaceId: updated.workspaceId,
      projectId: updated.projectId,
    };
  }

  private async access(
    tx: SqlExecutor,
    actor: Actor,
    workspaceId: string,
  ): Promise<{ seeAll: boolean }> {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    if (row.memberRole === null && !privileged) {
      throw new NotFoundError('Workspace', workspaceId);
    }
    return { seeAll: privileged };
  }

  private async visibleProject(
    tx: SqlExecutor,
    seeAll: boolean,
    userId: string,
    workspaceId: string,
    projectId: string,
  ): Promise<ProjectRow> {
    const project = await this.projects.findInWorkspace(tx, workspaceId, projectId);
    if (project === null) {
      throw new NotFoundError('Project', projectId);
    }
    if (!seeAll && !(await this.projects.canOpenProject(tx, projectId, userId))) {
      throw new NotFoundError('Project', projectId);
    }
    return project;
  }

  private async assertCanInvite(
    tx: SqlExecutor,
    seeAll: boolean,
    userId: string,
    projectId: string,
  ): Promise<void> {
    if (seeAll || (await this.projects.isProjectOwner(tx, projectId, userId))) {
      return;
    }
    throw new AuthorizationError(
      'FORBIDDEN',
      'Only a project owner or a workspace admin can invite people',
    );
  }

  private async allocateCode(
    tx: SqlExecutor,
    workspaceId: string,
    name: string,
    requested: string | undefined,
  ): Promise<string> {
    if (requested !== undefined) {
      if (await this.projects.codeTaken(tx, workspaceId, requested)) {
        throw new ConflictError('PROJECT_CODE_TAKEN', 'That project code is already used');
      }
      return requested;
    }

    const base = slugify(name);
    if (!(await this.projects.codeTaken(tx, workspaceId, base))) {
      return base;
    }
    for (let suffix = 2; suffix < 50; suffix += 1) {
      const next = `${base.slice(0, 36)}-${suffix}`;
      if (!(await this.projects.codeTaken(tx, workspaceId, next))) {
        return next;
      }
    }
    throw new ConflictError('PROJECT_CODE_TAKEN', 'That project code is already used');
  }

  private invitationText(message: OutboundInvite): string {
    const project = message.project;
    const review = `${this.config.frontendUrl}/projects/invite?token=${message.token}`;
    const lines = [
      `Hello ${message.firstName || 'there'},`,
      '',
      `You have been invited to the project ${project.name} in ${project.workspaceName}.`,
      '',
      `Code: ${project.code}`,
      `Status: ${project.statusName}`,
      `Priority: ${project.priorityName}`,
      `Health: ${project.healthName}`,
      `Role offered: ${message.role}`,
    ];
    if (project.departmentName) {
      lines.push(`Department: ${project.departmentName}`);
    }
    if (project.startOn) {
      lines.push(`Starts: ${project.startOn}`);
    }
    if (project.dueOn) {
      lines.push(`Due: ${project.dueOn}`);
    }
    if (project.description) {
      lines.push('', project.description);
    }
    lines.push(
      '',
      'Review the invitation and choose accept or decline:',
      review,
      '',
      'Accepting gives you access to this project. It does not sign you in.',
      'The invitation can be answered only once. If you already answered, the page shows that decision.',
    );
    return lines.join('\n');
  }
}

export type InvitationView = {
  projectName: string;
  workspaceName: string;
  workspaceId: string;
  projectId: string;
  description: string | null;
  code: string;
  projectStatus: string;
  priority: string;
  health: string;
  startOn: string | null;
  dueOn: string | null;
  department: string | null;
  role: string;
  status: DecisionResult['status'];
  expiresAt: string;
};

function toView(invitation: InvitationRow): InvitationView {
  return {
    projectName: invitation.projectName,
    workspaceName: invitation.workspaceName,
    workspaceId: invitation.workspaceId,
    projectId: invitation.projectId,
    description: invitation.description,
    code: invitation.code,
    projectStatus: invitation.projectStatus,
    priority: invitation.priority,
    health: invitation.health,
    startOn: invitation.startOn,
    dueOn: invitation.dueOn,
    department: invitation.department,
    role: invitation.role,
    status: displayedStatus(invitation),
    expiresAt: invitation.expiresAt.toISOString(),
  };
}

function displayedStatus(invitation: InvitationRow): DecisionResult['status'] {
  if (
    invitation.status === 'pending' &&
    invitation.expiresAt.getTime() <= Date.now()
  ) {
    return 'expired';
  }
  if (
    invitation.status === 'accepted' ||
    invitation.status === 'declined' ||
    invitation.status === 'revoked' ||
    invitation.status === 'pending'
  ) {
    return invitation.status;
  }
  return 'pending';
}

function unchanged(invitation: InvitationRow, status: DecisionResult['status']): DecisionResult {
  return {
    changed: false,
    status,
    projectName: invitation.projectName,
    workspaceName: invitation.workspaceName,
    workspaceId: invitation.workspaceId,
    projectId: invitation.projectId,
  };
}

function displayName(person: PersonRow): string {
  const name = `${person.firstName} ${person.lastName}`.trim();
  return name.length > 0 ? name : person.email;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function blankToNull(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base.length > 0 ? base : 'project';
}
