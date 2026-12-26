import { randomUUID } from 'node:crypto';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type {
  AddTeamMemberBody,
  CreateTeamBody,
  InviteTeamBody,
  LinkProjectBody,
  UpdateTeamBody,
  UpdateTeamMemberBody,
} from '../dtos/team.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { ValidationError } from '../errors/validation-error.js';
import { TeamRepository, type TeamInviteRow, type TeamMemberRow, type TeamProjectRow, type TeamRow } from '../repositories/team.repository.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export class TeamService {
  private readonly teams = new TeamRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly mailer: Mailer,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly permissions: PermissionService,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      return this.teams.overview(tx, workspaceId, actor.userId, access.seeAll);
    });
  }

  async list(actor: Actor, workspaceId: string): Promise<TeamRow[]> {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      return this.teams.list(tx, workspaceId, actor.userId, access.seeAll);
    });
  }

  async get(actor: Actor, workspaceId: string, teamId: string) {
    return this.sql.read(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      const team = await this.teams.find(tx, workspaceId, teamId);
      if (team === null) throw new NotFoundError('Team', teamId);
      const [members, projects, pendingInvites] = [
        await this.teams.members(tx, teamId),
        await this.teams.projects(tx, teamId),
        await this.teams.pendingInvitesForTeam(tx, teamId),
      ];
      return {
        team: { ...team, myRole: await this.teams.memberRole(tx, teamId, actor.userId) },
        members,
        projects,
        pendingInvites,
      };
    });
  }

  async update(actor: Actor, workspaceId: string, teamId: string, body: UpdateTeamBody) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanManage(tx, access.seeAll, actor.userId, teamId);
      if (body.name && (await this.teams.nameTaken(tx, workspaceId, body.name, teamId))) {
        throw new ConflictError('TEAM_NAME_TAKEN', 'A team with that name already exists');
      }
      await this.teams.updateTeam(tx, workspaceId, teamId, {
        name: body.name,
        description: body.description,
      });
      return this.get(actor, workspaceId, teamId);
    });
  }

  async addMember(actor: Actor, workspaceId: string, teamId: string, body: AddTeamMemberBody) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanManage(tx, access.seeAll, actor.userId, teamId);
      const person = await this.projects.workspaceMember(tx, workspaceId, body.userId);
      if (person === null) throw new ValidationError({ userId: 'Must be a workspace member' });
      if ((await this.teams.memberRole(tx, teamId, body.userId)) !== null) {
        throw new ConflictError('ALREADY_MEMBER', 'User is already on this team');
      }
      await this.teams.insertMember(tx, teamId, body.userId, body.role);
      return this.get(actor, workspaceId, teamId);
    });
  }

  async updateMember(actor: Actor, workspaceId: string, teamId: string, userId: string, body: UpdateTeamMemberBody) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanManage(tx, access.seeAll, actor.userId, teamId);
      const currentRole = await this.teams.memberRole(tx, teamId, userId);
      if (currentRole === null) {
        throw new NotFoundError('Team member', userId);
      }
      if (body.role === 'lead') {
        await this.teams.demoteLeads(tx, teamId, userId);
      } else if (currentRole === 'lead') {
        throw new ValidationError({ role: 'Transfer lead to another member before changing the current lead role' });
      }
      await this.teams.setMemberRole(tx, teamId, userId, body.role);
      return this.get(actor, workspaceId, teamId);
    });
  }

  async archive(actor: Actor, workspaceId: string, teamId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      if (!access.seeAll && (await this.teams.memberRole(tx, teamId, actor.userId)) !== 'lead') {
        throw new AuthorizationError('FORBIDDEN', 'Only the team lead or a workspace admin can archive this team');
      }
      if (!(await this.teams.archive(tx, workspaceId, teamId))) throw new NotFoundError('Team', teamId);
    });
  }

  async removeMember(actor: Actor, workspaceId: string, teamId: string, userId: string) {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      const targetRole = await this.teams.memberRole(tx, teamId, userId);
      if (targetRole === null) throw new NotFoundError('Team member', userId);
      const actorRole = await this.teams.memberRole(tx, teamId, actor.userId);
      const canManage = access.seeAll || actorRole === 'lead' || actorRole === 'manager';
      if (!canManage && actor.userId !== userId) {
        throw new AuthorizationError('FORBIDDEN', 'You can only remove yourself from this team');
      }
      if (targetRole === 'lead') {
        throw new ValidationError({ userId: 'Assign a new team lead before removing the current lead' });
      }
      await this.teams.removeMember(tx, teamId, userId);
      return this.get(actor, workspaceId, teamId);
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateTeamBody): Promise<TeamRow> {
    return this.sql.run(async (tx) => {
      await this.access(tx, actor, workspaceId);
      if (await this.teams.nameTaken(tx, workspaceId, input.name)) {
        throw new ConflictError('TEAM_NAME_TAKEN', 'A team with that name already exists');
      }
      const id = randomUUID();
      const leadMember = await this.projects.workspaceMember(tx, workspaceId, input.leadUserId);
      if (leadMember === null) {
        throw new ValidationError({ leadUserId: 'Team lead must be a member of this workspace' });
      }
      await this.teams.insertTeam(tx, {
        id,
        workspaceId,
        name: input.name,
        description: input.description?.trim() || null,
        createdBy: actor.userId,
      });
      await this.teams.insertMember(tx, id, input.leadUserId, 'lead');
      if (actor.userId !== input.leadUserId) {
        const creator = await this.projects.workspaceMember(tx, workspaceId, actor.userId);
        if (creator !== null) {
          await this.teams.insertMember(tx, id, actor.userId, 'manager');
        }
      }
      const rows = await this.teams.list(tx, workspaceId, actor.userId, true);
      const created = rows.find((row) => row.id === id);
      if (created === undefined) throw new NotFoundError('Team', id);
      return created;
    });
  }

  async invite(actor: Actor, workspaceId: string, teamId: string, input: InviteTeamBody) {
    const outcome = await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      const team = await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanInvite(tx, access.seeAll, actor.userId, teamId, input.role);
      const inviter = await this.projects.findUser(tx, actor.userId);
      const inviterName = inviter === null ? 'A teammate' : `${inviter.firstName} ${inviter.lastName}`.trim() || inviter.email;
      const invited: { userId: string; invitationId: string }[] = [];
      const skipped: { userId: string; reason: string }[] = [];
      const mail: { to: string; firstName: string; token: string; role: string }[] = [];

      for (const userId of [...new Set(input.userIds)]) {
        const person = await this.projects.workspaceMember(tx, workspaceId, userId);
        if (person === null) {
          skipped.push({ userId, reason: 'not_in_workspace' });
          continue;
        }
        if ((await this.teams.memberRole(tx, teamId, userId)) !== null) {
          skipped.push({ userId, reason: 'already_member' });
          continue;
        }
        if (await this.teams.pendingInvite(tx, teamId, userId)) {
          skipped.push({ userId, reason: 'already_invited' });
          continue;
        }
        const invitationId = randomUUID();
        const token = randomToken();
        await this.teams.insertInvitation(tx, {
          id: invitationId,
          teamId,
          workspaceId,
          userId,
          invitedBy: actor.userId,
          role: input.role,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        });
        await this.teams.insertNotification(tx, {
          id: randomUUID(),
          userId,
          invitationId,
          title: `Invitation to ${team.name}`,
          body: `${inviterName} invited you to the ${team.name} team.`,
        });
        invited.push({ userId, invitationId });
        mail.push({ to: person.email, firstName: person.firstName, token, role: input.role });
      }
      return { invited, skipped, mail, teamName: team.name };
    });

    for (const message of outcome.mail) {
      try {
        const review = `${this.config.frontendUrl}/teams/invite?token=${message.token}`;
        await this.mailer.send({
          to: message.to,
          subject: `Invitation to ${outcome.teamName}`,
          text: [
            `Hello ${message.firstName || 'there'},`,
            '',
            `You have been invited to the team ${outcome.teamName}.`,
            `Role offered: ${message.role}`,
            '',
            'Open the notification in Holqen to accept or decline, or use this link:',
            review,
            '',
            'Accepting adds you to the team and the projects linked to it.',
          ].join('\n'),
        });
      } catch (error) {
        this.logger.warn({ err: error, to: message.to, teamId }, 'Team invitation email failed');
      }
    }
    return { invited: outcome.invited, skipped: outcome.skipped };
  }

  async link(actor: Actor, workspaceId: string, teamId: string, input: LinkProjectBody): Promise<TeamProjectRow[]> {
    return this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanManage(tx, access.seeAll, actor.userId, teamId);
      if (!(await this.projects.canOpenProject(tx, input.projectId, actor.userId)) && !access.seeAll) {
        throw new NotFoundError('Project', input.projectId);
      }
      const project = await this.projects.findInWorkspace(tx, workspaceId, input.projectId);
      if (project === null) throw new NotFoundError('Project', input.projectId);
      await this.teams.linkProject(tx, teamId, input.projectId, actor.userId);
      return this.teams.projects(tx, teamId);
    });
  }

  async unlink(actor: Actor, workspaceId: string, teamId: string, projectId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const access = await this.access(tx, actor, workspaceId);
      await this.visibleTeam(tx, access.seeAll, actor.userId, workspaceId, teamId);
      await this.assertCanManage(tx, access.seeAll, actor.userId, teamId);
      await this.teams.unlinkProject(tx, teamId, projectId);
    });
  }

  async respond(actor: Actor, invitationId: string, decision: 'accept' | 'decline') {
    return this.sql.run(async (tx) => {
      const invitation = await this.teams.findInvitationForUser(tx, invitationId, actor.userId);
      if (invitation === null) throw new NotFoundError('Invitation', invitationId);
      return this.decide(tx, invitation, decision);
    });
  }

  async preview(token: string) {
    return this.sql.read(async (tx) => {
      const invitation = await this.teams.findInvitationByToken(tx, hashToken(token));
      if (invitation === null) throw new NotFoundError('Invitation');
      return {
        teamName: invitation.teamName,
        workspaceName: invitation.workspaceName,
        workspaceId: invitation.workspaceId,
        teamId: invitation.teamId,
        role: invitation.role,
        status: displayed(invitation),
      };
    });
  }

  async respondByToken(token: string, decision: 'accept' | 'decline') {
    return this.sql.run(async (tx) => {
      const invitation = await this.teams.findInvitationByToken(tx, hashToken(token));
      if (invitation === null) throw new NotFoundError('Invitation');
      return this.decide(tx, invitation, decision);
    });
  }

  private async decide(tx: SqlExecutor, invitation: TeamInviteRow, decision: 'accept' | 'decline') {
    const current = displayed(invitation);
    if (current !== 'pending') {
      return { changed: false, status: current, teamName: invitation.teamName, workspaceName: invitation.workspaceName, workspaceId: invitation.workspaceId, teamId: invitation.teamId };
    }
    const status = decision === 'accept' ? 'accepted' : 'declined';
    const updated = await this.teams.decideIfPending(tx, invitation.id, status);
    if (updated === null) {
      return { changed: false, status: current, teamName: invitation.teamName, workspaceName: invitation.workspaceName, workspaceId: invitation.workspaceId, teamId: invitation.teamId };
    }
    if (status === 'accepted') {
      await this.teams.insertMember(tx, updated.teamId, updated.userId, updated.role);
    }
    return { changed: true, status, teamName: updated.teamName, workspaceName: updated.workspaceName, workspaceId: updated.workspaceId, teamId: updated.teamId };
  }

  private async visibleTeam(tx: SqlExecutor, seeAll: boolean, userId: string, workspaceId: string, teamId: string) {
    const team = await this.teams.find(tx, workspaceId, teamId);
    if (team === null) throw new NotFoundError('Team', teamId);
    if (!seeAll && (await this.teams.memberRole(tx, teamId, userId)) === null) {
      throw new NotFoundError('Team', teamId);
    }
    return team;
  }

  private async assertCanManage(tx: SqlExecutor, seeAll: boolean, userId: string, teamId: string) {
    const role = await this.teams.memberRole(tx, teamId, userId);
    if (seeAll || role === 'lead' || role === 'manager') return;
    throw new AuthorizationError('FORBIDDEN', 'Only a team lead, manager, or workspace admin can manage this team');
  }

  private async assertCanInvite(tx: SqlExecutor, seeAll: boolean, userId: string, teamId: string, role: string) {
    const mine = await this.teams.memberRole(tx, teamId, userId);
    if (seeAll || mine === 'lead') return;
    if (mine === 'manager' && role === 'member') return;
    throw new AuthorizationError('FORBIDDEN', 'You cannot invite that role to this team');
  }

  private async access(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);

    let rbacSeeAll = false;
    if (!actor.isSuper) {
      const teamsLevel = await this.permissions.levelFor(actor, 'people.teams');
      const workLevel = await this.permissions.levelFor(actor, 'work.projects');
      rbacSeeAll = teamsLevel >= AccessLevel.UPDATE || workLevel >= AccessLevel.UPDATE;
    }
    const orgAdmin = actor.isOrgAdmin && row.sameOrganization;
    const workspaceAdmin = row.memberRole === 'admin';
    const seeAll = orgAdmin || workspaceAdmin || rbacSeeAll;

    if (row.memberRole === null && !seeAll) throw new NotFoundError('Workspace', workspaceId);
    return { seeAll };
  }
}

function displayed(invitation: TeamInviteRow) {
  if (invitation.status === 'pending' && invitation.expiresAt.getTime() <= Date.now()) return 'expired' as const;
  return invitation.status as 'pending' | 'accepted' | 'declined' | 'revoked';
}

// silence unused type in case members are only returned via get
export type { TeamMemberRow };
