import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { TeamInvitationRecord } from '../persistence/team-invitation.record.js';
import { TeamMemberRecord } from '../persistence/team-member.record.js';
import { TeamRecord } from '../persistence/team.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type TeamRow = {
  id: string;
  name: string;
  description: string | null;
  myRole: string | null;
  memberCount: number;
  projectCount: number;
};

export type TeamMemberRow = {
  userId: string;
  name: string | null;
  email: string;
  role: string;
  joinedAt: string;
  /** Their People profile in the team's workspace, when HR has one. */
  employeeId: string | null;
};

export type TeamProjectRow = {
  id: string;
  name: string;
  code: string;
};

export type TeamInviteRow = {
  id: string;
  teamId: string;
  workspaceId: string;
  userId: string;
  role: string;
  status: string;
  expiresAt: Date;
  teamName: string;
  workspaceName: string;
};

export class TeamRepository {
  async list(sql: SqlExecutor, workspaceId: string, userId: string, seeAll: boolean): Promise<TeamRow[]> {
    return sql.query<TeamRow>(
      `SELECT t.id,
              t.name,
              t.description,
              me.role AS "myRole",
              (SELECT count(*)::int FROM wrk_team_members m WHERE m.team_id = t.id) AS "memberCount",
              (SELECT count(*)::int FROM wrk_team_projects p WHERE p.team_id = t.id) AS "projectCount"
         FROM wrk_teams t
         LEFT JOIN wrk_team_members me ON me.team_id = t.id AND me.user_id = $2
        WHERE t.workspace_id = $1
          AND t.deleted_at IS NULL
          AND ($3::boolean OR me.user_id IS NOT NULL)
        ORDER BY t.name`,
      [workspaceId, userId, seeAll],
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, teamId: string): Promise<{ id: string; name: string; description: string | null } | null> {
    // const rows = await sql.query<{ id: string; name: string; description: string | null }>(
    //   `SELECT id, name, description
    //      FROM wrk_teams
    //     WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    //   [teamId, workspaceId],
    // );
    const row = await orm().findOne(TeamRecord, {
      where: { id: teamId, workspaceId, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { id: row.id, name: row.name, description: row.description };
  }

  async nameTaken(sql: SqlExecutor, workspaceId: string, name: string, exceptTeamId?: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM wrk_teams
        WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, exceptTeamId ?? null],
    );
    return rows.length > 0;
  }

  async insertTeam(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; name: string; description: string | null; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO wrk_teams (id, workspace_id, name, description, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.workspaceId, input.name, input.description, input.createdBy],
    );
  }

  async updateTeam(
    sql: SqlExecutor,
    workspaceId: string,
    teamId: string,
    patch: { name?: string; description?: string | null },
  ): Promise<void> {
    await sql.query(
      `UPDATE wrk_teams
          SET name = coalesce($3, name),
              description = coalesce($4, description),
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [teamId, workspaceId, patch.name ?? null, patch.description ?? null],
    );
  }

  async overview(sql: SqlExecutor, workspaceId: string, userId: string, seeAll: boolean) {
    const rows = await sql.query<{
      teamCount: number;
      memberCount: number;
      projectLinks: number;
      pendingInvites: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM wrk_teams t
           WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
             AND ($3::boolean OR EXISTS (SELECT 1 FROM wrk_team_members m WHERE m.team_id = t.id AND m.user_id = $2))) AS "teamCount",
         (SELECT count(*)::int FROM wrk_team_members m
           JOIN wrk_teams t ON t.id = m.team_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
            AND ($3::boolean OR m.user_id = $2)) AS "memberCount",
         (SELECT count(*)::int FROM wrk_team_projects tp
           JOIN wrk_teams t ON t.id = tp.team_id
          WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
            AND ($3::boolean OR EXISTS (SELECT 1 FROM wrk_team_members m WHERE m.team_id = t.id AND m.user_id = $2))) AS "projectLinks",
         (SELECT count(*)::int FROM wrk_team_invitations i
           JOIN wrk_teams t ON t.id = i.team_id
          WHERE t.workspace_id = $1 AND i.status = 'pending' AND i.expires_at > now()
            AND ($3::boolean OR EXISTS (SELECT 1 FROM wrk_team_members m WHERE m.team_id = t.id AND m.user_id = $2 AND m.role IN ('lead','manager')))) AS "pendingInvites"`,
      [workspaceId, userId, seeAll],
    );
    return rows[0] ?? { teamCount: 0, memberCount: 0, projectLinks: 0, pendingInvites: 0 };
  }

  async pendingInvitesForTeam(sql: SqlExecutor, teamId: string) {
    return sql.query<{ id: string; userId: string; name: string | null; email: string; role: string; expiresAt: string }>(
      `SELECT i.id,
              i.user_id AS "userId",
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS name,
              u.email,
              i.role,
              i.expires_at AS "expiresAt"
         FROM wrk_team_invitations i
         JOIN core_users u ON u.id = i.user_id
        WHERE i.team_id = $1 AND i.status = 'pending' AND i.expires_at > now()
        ORDER BY i.created_at DESC`,
      [teamId],
    );
  }

  /** Archive: the team disappears from lists; its members and project links are released. */
  async archive(sql: SqlExecutor, workspaceId: string, teamId: string): Promise<boolean> {
    const rows = await sql.query(
      `UPDATE wrk_teams SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
      [teamId, workspaceId],
    );
    if (rows.length === 0) return false;
    await sql.query(`DELETE FROM wrk_team_projects WHERE team_id = $1`, [teamId]);
    await sql.query(`DELETE FROM wrk_team_members WHERE team_id = $1`, [teamId]);
    return true;
  }

  async removeMember(sql: SqlExecutor, teamId: string, userId: string): Promise<boolean> {
    const rows = await sql.query<{ role: string }>(
      `DELETE FROM wrk_team_members WHERE team_id = $1 AND user_id = $2 RETURNING role`,
      [teamId, userId],
    );
    return rows.length > 0;
  }

  async setMemberRole(sql: SqlExecutor, teamId: string, userId: string, role: string): Promise<void> {
    await sql.query(`UPDATE wrk_team_members SET role = $3 WHERE team_id = $1 AND user_id = $2`, [teamId, userId, role]);
  }

  async demoteLeads(sql: SqlExecutor, teamId: string, exceptUserId: string): Promise<void> {
    await sql.query(
      `UPDATE wrk_team_members SET role = 'manager'
        WHERE team_id = $1 AND user_id <> $2 AND role = 'lead'`,
      [teamId, exceptUserId],
    );
  }

  async insertMember(sql: SqlExecutor, teamId: string, userId: string, role: string): Promise<void> {
    await sql.query(
      `INSERT INTO wrk_team_members (team_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (team_id, user_id) DO NOTHING`,
      [teamId, userId, role],
    );
  }

  async memberRole(sql: SqlExecutor, teamId: string, userId: string): Promise<string | null> {
    // const rows = await sql.query<{ role: string }>(
    //   `SELECT role FROM wrk_team_members WHERE team_id = $1 AND user_id = $2`,
    //   [teamId, userId],
    // );
    const row = await orm().findOne(TeamMemberRecord, { where: { teamId, userId } });
    return row?.role ?? null;
  }

  async members(sql: SqlExecutor, teamId: string): Promise<TeamMemberRow[]> {
    return sql.query<TeamMemberRow>(
      `SELECT m.user_id AS "userId",
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS name,
              u.email,
              m.role,
              m.joined_at AS "joinedAt",
              e.id AS "employeeId"
         FROM wrk_team_members m
         JOIN core_users u ON u.id = m.user_id
         JOIN wrk_teams t ON t.id = m.team_id
         LEFT JOIN peo_employees e ON e.user_id = m.user_id AND e.workspace_id = t.workspace_id AND e.deleted_at IS NULL
        WHERE m.team_id = $1
        ORDER BY CASE m.role WHEN 'lead' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, u.first_name`,
      [teamId],
    );
  }

  async projects(sql: SqlExecutor, teamId: string): Promise<TeamProjectRow[]> {
    return sql.query<TeamProjectRow>(
      `SELECT p.id, p.name, p.code
         FROM wrk_team_projects tp
         JOIN prj_projects p ON p.id = tp.project_id
        WHERE tp.team_id = $1 AND p.deleted_at IS NULL
        ORDER BY p.name`,
      [teamId],
    );
  }

  async linkProject(sql: SqlExecutor, teamId: string, projectId: string, userId: string): Promise<void> {
    await sql.query(
      `INSERT INTO wrk_team_projects (team_id, project_id, linked_by)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [teamId, projectId, userId],
    );
  }

  async unlinkProject(sql: SqlExecutor, teamId: string, projectId: string): Promise<void> {
    await sql.query(`DELETE FROM wrk_team_projects WHERE team_id = $1 AND project_id = $2`, [teamId, projectId]);
  }

  async pendingInvite(sql: SqlExecutor, teamId: string, userId: string): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok FROM wrk_team_invitations
    //     WHERE team_id = $1 AND user_id = $2 AND status = 'pending'`,
    //   [teamId, userId],
    // );
    return orm().exists(TeamInvitationRecord, {
      where: { teamId, userId, status: 'pending' },
    });
  }

  async insertInvitation(
    sql: SqlExecutor,
    input: {
      id: string;
      teamId: string;
      workspaceId: string;
      userId: string;
      invitedBy: string;
      role: string;
      tokenHash: string;
      expiresAt: Date;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO wrk_team_invitations (
         id, team_id, workspace_id, user_id, invited_by, role, token_hash, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [input.id, input.teamId, input.workspaceId, input.userId, input.invitedBy, input.role, input.tokenHash, input.expiresAt],
    );
  }

  async insertNotification(
    sql: SqlExecutor,
    input: { id: string; userId: string; invitationId: string; title: string; body: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_notifications (id, user_id, team_invitation_id, title, body)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.userId, input.invitationId, input.title, input.body],
    );
  }

  async findInvitationForUser(sql: SqlExecutor, invitationId: string, userId: string): Promise<TeamInviteRow | null> {
    const rows = await sql.query<TeamInviteRow>(
      `SELECT i.id,
              i.team_id AS "teamId",
              i.workspace_id AS "workspaceId",
              i.user_id AS "userId",
              i.role,
              i.status,
              i.expires_at AS "expiresAt",
              t.name AS "teamName",
              w.name AS "workspaceName"
         FROM wrk_team_invitations i
         JOIN wrk_teams t ON t.id = i.team_id
         JOIN core_workspaces w ON w.id = i.workspace_id
        WHERE i.id = $1 AND i.user_id = $2`,
      [invitationId, userId],
    );
    return rows[0] ?? null;
  }

  async findInvitationByToken(sql: SqlExecutor, tokenHash: string): Promise<TeamInviteRow | null> {
    const rows = await sql.query<TeamInviteRow>(
      `SELECT i.id,
              i.team_id AS "teamId",
              i.workspace_id AS "workspaceId",
              i.user_id AS "userId",
              i.role,
              i.status,
              i.expires_at AS "expiresAt",
              t.name AS "teamName",
              w.name AS "workspaceName"
         FROM wrk_team_invitations i
         JOIN wrk_teams t ON t.id = i.team_id
         JOIN core_workspaces w ON w.id = i.workspace_id
        WHERE i.token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  async decideIfPending(sql: SqlExecutor, invitationId: string, status: string): Promise<TeamInviteRow | null> {
    const rows = await sql.query<{ id: string; userId: string }>(
      `UPDATE wrk_team_invitations
          SET status = $2, decided_at = now()
        WHERE id = $1 AND status = 'pending' AND expires_at > now()
        RETURNING id, user_id AS "userId"`,
      [invitationId, status],
    );
    const row = rows[0];
    if (!row) return null;
    return this.findInvitationForUser(sql, invitationId, row.userId);
  }
}
