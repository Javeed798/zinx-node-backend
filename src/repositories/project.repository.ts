import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import type { PageQuery } from '../http/page.js';
import { ProjectInvitationRecord } from '../persistence/project-invitation.record.js';
import { ProjectMemberRecord } from '../persistence/project-member.record.js';
import { ProjectNotificationRecord } from '../persistence/project-notification.record.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { UserRecord } from '../persistence/user.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type ProjectRow = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  code: string;
  description: string | null;
  statusId: string;
  statusName: string;
  statusCode: string;
  statusColor: string | null;
  priorityId: string;
  priorityName: string;
  priorityColor: string | null;
  healthId: string;
  healthName: string;
  healthColor: string | null;
  startOn: string | null;
  dueOn: string | null;
  color: string | null;
  departmentId: string | null;
  departmentName: string | null;
  budgetAmount: string | null;
  currencyId: string;
  currencyCode: string;
  currencyName: string;
  ownerUserId: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type PersonRow = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
};

export type MemberRow = PersonRow & {
  role: string;
  joinedAt: Date;
  /** Their People profile in the project's workspace, when HR has one. */
  employeeId?: string | null;
};

export type ProjectTeamRow = { id: string; name: string; memberCount: number; linkedAt: Date };

export type InvitationRow = {
  id: string;
  projectId: string;
  workspaceId: string;
  userId: string;
  invitedBy: string;
  role: string;
  status: string;
  expiresAt: Date;
  projectName: string;
  workspaceName: string;
  description: string | null;
  code: string;
  projectStatus: string;
  priority: string;
  health: string;
  startOn: string | null;
  dueOn: string | null;
  department: string | null;
};

export type WorkspaceInvitationRow = {
  kind: 'project' | 'team';
  id: string;
  targetName: string;
  targetId: string;
  role: string;
  status: string;
  email: string;
  firstName: string;
  lastName: string;
  createdAt: Date;
  expiresAt: Date;
};

export type ProjectInvitationRow = {
  id: string;
  role: string;
  status: string;
  expiresAt: Date;
  decidedAt: Date | null;
  createdAt: Date;
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  invitedByFirstName: string;
  invitedByLastName: string;
  invitedByEmail: string;
};

export type ActivityRow = {
  kind: string;
  action: string;
  subject: string;
  at: Date;
  detail: string | null;
};

export type BoardCardRow = {
  id: string;
  name: string;
  description: string | null;
  statusId: string;
  statusName: string;
  statusCode: string;
  statusColor: string | null;
  kind: string;
  projectId: string;
  projectName: string;
  projectCode: string;
  parentId: string | null;
  priorityId: string | null;
  priorityName: string | null;
  priorityColor: string | null;
  labelName: string | null;
  labelColor: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  dueOn: string | null;
  startOn: string | null;
  estimateMinutes: number | null;
  childCount: number;
  childDone: number;
  checkCount: number;
  checkDone: number;
};

export type NotificationRow = {
  id: string;
  title: string;
  body: string;
  readAt: Date | null;
  createdAt: Date;
  invitationId: string | null;
  teamInvitationId: string | null;
  invitationStatus: string | null;
  expiresAt: Date | null;
  projectId: string | null;
  workspaceId: string | null;
  teamId: string | null;
  teamName: string | null;
  kind: string | null;
};

const PROJECT_COLUMNS = `
  p.id,
  p.workspace_id AS "workspaceId",
  w.name AS "workspaceName",
  p.name,
  p.code,
  p.description,
  st.id AS "statusId",
  st.name AS "statusName",
  st.code AS "statusCode",
  st.color AS "statusColor",
  pr.color AS "priorityColor",
  he.color AS "healthColor",
  pr.id AS "priorityId",
  pr.name AS "priorityName",
  he.id AS "healthId",
  he.name AS "healthName",
  p.start_on::text AS "startOn",
  p.due_on::text AS "dueOn",
  p.color,
  dp.id AS "departmentId",
  dp.name AS "departmentName",
  p.budget_amount::text AS "budgetAmount",
  cu.id AS "currencyId",
  cu.code AS "currencyCode",
  cu.name AS "currencyName",
  p.owner_user_id AS "ownerUserId",
  p.created_by AS "createdBy",
  p.created_at AS "createdAt",
  p.updated_at AS "updatedAt"
`;

const PROJECT_JOINS = `
  JOIN cfg_options st ON st.id = p.status_id
  JOIN cfg_options pr ON pr.id = p.priority_id
  JOIN cfg_options he ON he.id = p.health_id
  LEFT JOIN cfg_options dp ON dp.id = p.department_id
  JOIN cfg_options cu ON cu.id = p.currency_id
`;

export class ProjectRepository {
  async workspaceAccess(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<{ memberRole: string | null; sameOrganization: boolean }> {
    const rows = await sql.query<{ memberRole: string | null; sameOrganization: boolean }>(
      `SELECT m.role AS "memberRole",
              (u.organization_id IS NOT NULL AND u.organization_id = w.organization_id) AS "sameOrganization"
         FROM core_workspaces w
         JOIN core_users u ON u.id = $2 AND u.deleted_at IS NULL
         LEFT JOIN core_members m
           ON m.workspace_id = w.id
          AND m.user_id = u.id
          AND m.deleted_at IS NULL
        WHERE w.id = $1
          AND w.deleted_at IS NULL`,
      [workspaceId, userId],
    );
    return rows[0] ?? { memberRole: null, sameOrganization: false };
  }

  async canOpenProject(sql: SqlExecutor, projectId: string, userId: string): Promise<boolean> {
    if (await this.isProjectMember(sql, projectId, userId)) return true;
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok
         FROM wrk_team_projects tp
         JOIN wrk_team_members tm ON tm.team_id = tp.team_id
        WHERE tp.project_id = $1 AND tm.user_id = $2`,
      [projectId, userId],
    );
    return rows.length > 0;
  }

  async visibleProjectIds(sql: SqlExecutor, workspaceId: string, userId: string): Promise<string[]> {
    const rows = await sql.query<{ id: string }>(
      `SELECT p.id
         FROM prj_projects p
        WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
          AND (
            EXISTS (SELECT 1 FROM prj_members m WHERE m.project_id = p.id AND m.user_id = $2)
            OR EXISTS (
              SELECT 1 FROM wrk_team_projects tp
              JOIN wrk_team_members tm ON tm.team_id = tp.team_id
              WHERE tp.project_id = p.id AND tm.user_id = $2
            )
          )`,
      [workspaceId, userId],
    );
    return rows.map((r) => r.id);
  }

  async isProjectMember(
    sql: SqlExecutor,
    projectId: string,
    userId: string,
  ): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok
    //      FROM prj_members
    //     WHERE project_id = $1
    //       AND user_id = $2`,
    //   [projectId, userId],
    // );
    return orm().exists(ProjectMemberRecord, { where: { projectId, userId } });
  }

  async isProjectOwner(
    sql: SqlExecutor,
    projectId: string,
    userId: string,
  ): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok
    //      FROM prj_members
    //     WHERE project_id = $1
    //       AND user_id = $2
    //       AND role = 'owner'`,
    //   [projectId, userId],
    // );
    return orm().exists(ProjectMemberRecord, { where: { projectId, userId, role: 'owner' } });
  }

  async codeTaken(sql: SqlExecutor, workspaceId: string, code: string): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok
    //      FROM prj_projects
    //     WHERE workspace_id = $1
    //       AND code = $2
    //       AND deleted_at IS NULL`,
    //   [workspaceId, code],
    // );
    return orm().exists(ProjectRecord, {
      where: { workspaceId, code, deletedAt: IsNull() },
    });
  }

  async insertProject(
    sql: SqlExecutor,
    input: {
      id: string;
      workspaceId: string;
      name: string;
      code: string;
      description: string | null;
      statusId: string;
      priorityId: string;
      healthId: string;
      startOn: string | null;
      dueOn: string | null;
      color: string | null;
      departmentId: string | null;
      budgetAmount: number | null;
      currencyId: string;
      ownerUserId: string;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_projects (
         id, workspace_id, name, code, description, status_id, priority_id, health_id,
         start_on, due_on, color, department_id, budget_amount, currency_id,
         owner_user_id, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14,
         $15, $16
       )`,
      [
        input.id,
        input.workspaceId,
        input.name,
        input.code,
        input.description,
        input.statusId,
        input.priorityId,
        input.healthId,
        input.startOn,
        input.dueOn,
        input.color,
        input.departmentId,
        input.budgetAmount,
        input.currencyId,
        input.ownerUserId,
        input.createdBy,
      ],
    );
  }

  async insertMember(
    sql: SqlExecutor,
    projectId: string,
    userId: string,
    role: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_members (project_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO NOTHING`,
      [projectId, userId, role],
    );
  }

  async updateProject(
    sql: SqlExecutor,
    workspaceId: string,
    projectId: string,
    input: {
      name: string;
      description: string | null;
      statusId: string;
      priorityId: string;
      healthId: string;
      startOn: string | null;
      dueOn: string | null;
      color: string | null;
      departmentId: string | null;
      budgetAmount: number | null;
      currencyId: string;
    },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_projects
          SET name = $3,
              description = $4,
              status_id = $5,
              priority_id = $6,
              health_id = $7,
              start_on = $8,
              due_on = $9,
              color = $10,
              department_id = $11,
              budget_amount = $12,
              currency_id = $13,
              version = version + 1,
              updated_at = now()
        WHERE id = $1
          AND workspace_id = $2
          AND deleted_at IS NULL
        RETURNING id`,
      [
        projectId,
        workspaceId,
        input.name,
        input.description,
        input.statusId,
        input.priorityId,
        input.healthId,
        input.startOn,
        input.dueOn,
        input.color,
        input.departmentId,
        input.budgetAmount,
        input.currencyId,
      ],
    );
    return rows.length > 0;
  }

  async archiveProject(sql: SqlExecutor, workspaceId: string, projectId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_projects
          SET deleted_at = now(),
              status_id = coalesce(
                (SELECT id FROM cfg_options
                  WHERE organization_id IS NULL AND kind = 'status' AND code = 'archived' AND deleted_at IS NULL),
                status_id),
              version = version + 1,
              updated_at = now()
        WHERE id = $1
          AND workspace_id = $2
          AND deleted_at IS NULL
        RETURNING id`,
      [projectId, workspaceId],
    );
    return rows.length > 0;
  }

  async listVisible(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
    page: PageQuery,
    q?: string,
  ): Promise<{ items: ProjectRow[]; total: number }> {
    const where = `
      WHERE p.workspace_id = $1
        AND p.deleted_at IS NULL
        AND (
          $3::boolean
          OR EXISTS (
            SELECT 1 FROM prj_members m
             WHERE m.project_id = p.id AND m.user_id = $2
          )
          OR EXISTS (
            SELECT 1 FROM wrk_team_projects tp
            JOIN wrk_team_members tm ON tm.team_id = tp.team_id
            WHERE tp.project_id = p.id AND tm.user_id = $2
          )
        )
        AND ($4::text IS NULL OR p.name ILIKE $4 OR p.code ILIKE $4)`;
    const params = [workspaceId, userId, seeAll, q ? `%${q}%` : null];
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM prj_projects p ${where}`,
      params,
    );
    const items = await sql.query<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS}
         FROM prj_projects p
         JOIN core_workspaces w ON w.id = p.workspace_id
         ${PROJECT_JOINS}
        ${where}
        ORDER BY p.created_at DESC
        LIMIT $5 OFFSET $6`,
      [...params, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async findInWorkspace(
    sql: SqlExecutor,
    workspaceId: string,
    projectId: string,
  ): Promise<ProjectRow | null> {
    const rows = await sql.query<ProjectRow>(
      `SELECT ${PROJECT_COLUMNS}
         FROM prj_projects p
         JOIN core_workspaces w ON w.id = p.workspace_id
         ${PROJECT_JOINS}
        WHERE p.id = $1
          AND p.workspace_id = $2
          AND p.deleted_at IS NULL`,
      [projectId, workspaceId],
    );
    return rows[0] ?? null;
  }

  /** Teams whose members reach this project through a team link. */
  async linkedTeams(sql: SqlExecutor, projectId: string): Promise<ProjectTeamRow[]> {
    return sql.query<ProjectTeamRow>(
      `SELECT t.id, t.name, tp.linked_at AS "linkedAt",
              (SELECT count(*)::int FROM wrk_team_members tm WHERE tm.team_id = t.id) AS "memberCount"
         FROM wrk_team_projects tp JOIN wrk_teams t ON t.id = tp.team_id AND t.deleted_at IS NULL
        WHERE tp.project_id = $1
        ORDER BY t.name`,
      [projectId],
    );
  }

  async listMembers(
    sql: SqlExecutor,
    projectId: string,
    page?: PageQuery,
  ): Promise<{ items: MemberRow[]; total: number }> {
    // const counted = await sql.query<{ total: number }>(
    //   `SELECT count(*)::int AS total FROM prj_members WHERE project_id = $1`,
    //   [projectId],
    // );
    const total = await orm().count(ProjectMemberRecord, { where: { projectId } });
    const limit = page ? `LIMIT $2 OFFSET $3` : '';
    const params = page ? [projectId, page.pageSize, page.offset] : [projectId];
    const items = await sql.query<MemberRow>(
      `SELECT u.id,
              u.email,
              u.first_name AS "firstName",
              u.last_name AS "lastName",
              m.role,
              m.joined_at AS "joinedAt",
              e.id AS "employeeId"
         FROM prj_members m
         JOIN core_users u ON u.id = m.user_id
         JOIN prj_projects p ON p.id = m.project_id
         LEFT JOIN peo_employees e ON e.user_id = m.user_id AND e.workspace_id = p.workspace_id AND e.deleted_at IS NULL
        WHERE m.project_id = $1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END,
                 u.first_name
        ${limit}`,
      params,
    );
    return { items, total };
  }

  async listCandidates(sql: SqlExecutor, workspaceId: string, projectId: string): Promise<PersonRow[]> {
    return sql.query<PersonRow>(
      `SELECT u.id, u.email, u.first_name AS "firstName", u.last_name AS "lastName"
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1
          AND m.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM prj_members pm
             WHERE pm.project_id = $2 AND pm.user_id = u.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM prj_invitations i
             WHERE i.project_id = $2
               AND i.user_id = u.id
               AND i.status = 'pending'
          )
        ORDER BY u.first_name, u.last_name`,
      [workspaceId, projectId],
    );
  }

  async findUser(
    sql: SqlExecutor,
    userId: string,
  ): Promise<PersonRow | null> {
    // const rows = await sql.query<PersonRow>(
    //   `SELECT id, email, first_name AS "firstName", last_name AS "lastName"
    //      FROM core_users
    //     WHERE id = $1
    //       AND deleted_at IS NULL`,
    //   [userId],
    // );
    const row = await orm().findOne(UserRecord, {
      where: { id: userId, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { id: row.id, email: row.email, firstName: row.firstName, lastName: row.lastName };
  }

  async workspaceMember(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<PersonRow | null> {
    const rows = await sql.query<PersonRow>(
      `SELECT u.id, u.email, u.first_name AS "firstName", u.last_name AS "lastName"
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1
          AND m.user_id = $2
          AND m.deleted_at IS NULL`,
      [workspaceId, userId],
    );
    return rows[0] ?? null;
  }

  async listWorkspaceInvitations(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
    page: PageQuery,
  ): Promise<{ items: WorkspaceInvitationRow[]; total: number }> {
    const source = `
      SELECT kind, id, "targetName", "targetId", role, status, email, "firstName", "lastName", "createdAt", "expiresAt"
        FROM (
          SELECT 'project'::text AS kind,
                 i.id,
                 p.name AS "targetName",
                 p.id AS "targetId",
                 i.role::text AS role,
                 CASE WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired' ELSE i.status::text END AS status,
                 u.email,
                 u.first_name AS "firstName",
                 u.last_name AS "lastName",
                 i.created_at AS "createdAt",
                 i.expires_at AS "expiresAt"
            FROM prj_invitations i
            JOIN prj_projects p ON p.id = i.project_id AND p.deleted_at IS NULL
            JOIN core_users u ON u.id = i.user_id
           WHERE i.workspace_id = $1
             AND (
               $3::boolean
               OR i.user_id = $2
               OR EXISTS (
                 SELECT 1 FROM prj_members m
                  WHERE m.project_id = p.id AND m.user_id = $2 AND m.role = 'owner'
               )
             )
          UNION ALL
          SELECT 'team'::text,
                 i.id,
                 t.name,
                 t.id,
                 i.role::text,
                 CASE WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired' ELSE i.status::text END,
                 u.email,
                 u.first_name,
                 u.last_name,
                 i.created_at,
                 i.expires_at
            FROM wrk_team_invitations i
            JOIN wrk_teams t ON t.id = i.team_id AND t.deleted_at IS NULL
            JOIN core_users u ON u.id = i.user_id
           WHERE i.workspace_id = $1
             AND (
               $3::boolean
               OR i.user_id = $2
               OR EXISTS (
                 SELECT 1 FROM wrk_team_members m
                  WHERE m.team_id = t.id AND m.user_id = $2 AND m.role IN ('lead', 'manager')
               )
             )
        ) invites`;
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM (${source}) counted`,
      [workspaceId, userId, seeAll],
    );
    const items = await sql.query<WorkspaceInvitationRow>(
      `${source} ORDER BY "createdAt" DESC LIMIT $4 OFFSET $5`,
      [workspaceId, userId, seeAll, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async listInvitations(
    sql: SqlExecutor,
    projectId: string,
    page: PageQuery,
    status?: string,
  ): Promise<{ items: ProjectInvitationRow[]; total: number }> {
    const statusSql =
      status === 'expired'
        ? `AND i.status = 'pending' AND i.expires_at <= now()`
        : status === 'pending'
          ? `AND i.status = 'pending' AND i.expires_at > now()`
          : status
            ? `AND i.status = $4`
            : '';
    const countParams = status && status !== 'expired' && status !== 'pending' ? [projectId, status] : [projectId];
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM prj_invitations i
        WHERE i.project_id = $1
          ${status === 'expired' ? `AND i.status = 'pending' AND i.expires_at <= now()` : status === 'pending' ? `AND i.status = 'pending' AND i.expires_at > now()` : status ? `AND i.status = $2` : ''}`,
      countParams,
    );
    const items = await sql.query<ProjectInvitationRow>(
      `SELECT i.id,
              i.role,
              CASE
                WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired'
                ELSE i.status
              END AS status,
              i.expires_at AS "expiresAt",
              i.decided_at AS "decidedAt",
              i.created_at AS "createdAt",
              u.id AS "userId",
              u.email,
              u.first_name AS "firstName",
              u.last_name AS "lastName",
              inviter.first_name AS "invitedByFirstName",
              inviter.last_name AS "invitedByLastName",
              inviter.email AS "invitedByEmail"
         FROM prj_invitations i
         JOIN core_users u ON u.id = i.user_id
         JOIN core_users inviter ON inviter.id = i.invited_by
        WHERE i.project_id = $1
          ${statusSql}
        ORDER BY i.created_at DESC
        LIMIT $2 OFFSET $3`,
      status && status !== 'expired' && status !== 'pending'
        ? [projectId, page.pageSize, page.offset, status]
        : [projectId, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async revokeIfPending(sql: SqlExecutor, projectId: string, invitationId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_invitations
          SET status = 'revoked',
              decided_at = now()
        WHERE id = $1
          AND project_id = $2
          AND status = 'pending'
          AND expires_at > now()
        RETURNING id`,
      [invitationId, projectId],
    );
    return rows.length > 0;
  }

  async pendingInvite(
    sql: SqlExecutor,
    projectId: string,
    userId: string,
  ): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok
    //      FROM prj_invitations
    //     WHERE project_id = $1
    //       AND user_id = $2
    //       AND status = 'pending'`,
    //   [projectId, userId],
    // );
    return orm().exists(ProjectInvitationRecord, {
      where: { projectId, userId, status: 'pending' },
    });
  }

  async insertInvitation(
    sql: SqlExecutor,
    input: {
      id: string;
      projectId: string;
      workspaceId: string;
      userId: string;
      invitedBy: string;
      role: string;
      tokenHash: string;
      expiresAt: Date;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_invitations (
         id, project_id, workspace_id, user_id, invited_by, role, token_hash, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.id,
        input.projectId,
        input.workspaceId,
        input.userId,
        input.invitedBy,
        input.role,
        input.tokenHash,
        input.expiresAt,
      ],
    );
  }

  async insertNotification(
    sql: SqlExecutor,
    input: { id: string; userId: string; invitationId: string; title: string; body: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO prj_notifications (id, user_id, invitation_id, title, body)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.userId, input.invitationId, input.title, input.body],
    );
  }

  async listActivity(
    sql: SqlExecutor,
    projectId: string,
    page: PageQuery,
  ): Promise<{ items: ActivityRow[]; total: number }> {
    const source = `
      SELECT kind, action, subject, at, detail FROM (
        SELECT 'project'::text AS kind, 'Created'::text AS action, p.name AS subject,
               p.created_at AS at, NULL::text AS detail
          FROM prj_projects p WHERE p.id = $1
        UNION ALL
        SELECT 'member', 'Joined', trim(u.first_name || ' ' || u.last_name), m.joined_at, m.role::text
          FROM prj_members m JOIN core_users u ON u.id = m.user_id
         WHERE m.project_id = $1
        UNION ALL
        SELECT 'task', 'Opened', t.name, t.created_at, NULL::text
          FROM prj_tasks t WHERE t.project_id = $1 AND t.deleted_at IS NULL
        UNION ALL
        SELECT 'task', 'Started', t.name, t.started_at, NULL::text
          FROM prj_tasks t
         WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.started_at IS NOT NULL
        UNION ALL
        SELECT 'task', 'Finished', t.name, t.completed_at, NULL::text
          FROM prj_tasks t
         WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.completed_at IS NOT NULL
        UNION ALL
        SELECT 'invitation', 'Invited', trim(u.first_name || ' ' || u.last_name), i.created_at, i.role::text
          FROM prj_invitations i JOIN core_users u ON u.id = i.user_id
         WHERE i.project_id = $1
        UNION ALL
        SELECT 'invitation', initcap(i.status::text), trim(u.first_name || ' ' || u.last_name), i.decided_at, i.role::text
          FROM prj_invitations i JOIN core_users u ON u.id = i.user_id
         WHERE i.project_id = $1 AND i.decided_at IS NOT NULL
      ) events`;
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM (${source}) counted`,
      [projectId],
    );
    const items = await sql.query<ActivityRow>(
      `${source} ORDER BY at DESC LIMIT $2 OFFSET $3`,
      [projectId, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async listBoard(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
    scope: 'projects' | 'tasks' | 'subtasks',
    projectId: string | null,
    taskId: string | null,
  ): Promise<BoardCardRow[]> {
    if (scope === 'projects') {
      return sql.query<BoardCardRow>(
        `SELECT p.id,
                p.name,
                p.description,
                p.status_id AS "statusId",
                st.name AS "statusName",
                st.code AS "statusCode",
                st.color AS "statusColor",
                'project'::text AS kind,
                p.id AS "projectId",
                p.name AS "projectName",
                p.code AS "projectCode",
                NULL::uuid AS "parentId",
                pr.id AS "priorityId",
                pr.name AS "priorityName",
                pr.color AS "priorityColor",
                dp.name AS "labelName",
                dp.color AS "labelColor",
                p.owner_user_id AS "assigneeId",
                NULLIF(trim(ou.first_name || ' ' || ou.last_name), '') AS "assigneeName",
                p.start_on::text AS "startOn",
                p.due_on::text AS "dueOn",
                NULL::int AS "estimateMinutes",
                (
                  SELECT count(*)::int FROM prj_tasks t
                   WHERE t.project_id = p.id AND t.deleted_at IS NULL AND t.parent_id IS NULL
                ) AS "childCount",
                (
                  SELECT count(*)::int
                    FROM prj_tasks t
                    JOIN cfg_options cs ON cs.id = t.status_id
                   WHERE t.project_id = p.id
                     AND t.deleted_at IS NULL
                     AND t.parent_id IS NULL
                     AND cs.code = 'completed'
                ) AS "childDone",
                0::int AS "checkCount",
                0::int AS "checkDone"
           FROM prj_projects p
           JOIN cfg_options st ON st.id = p.status_id
           JOIN cfg_options pr ON pr.id = p.priority_id
           LEFT JOIN cfg_options dp ON dp.id = p.department_id
           JOIN core_users ou ON ou.id = p.owner_user_id
          WHERE p.workspace_id = $1
            AND p.deleted_at IS NULL
            AND ($4::uuid IS NULL OR p.id = $4)
            AND (
              $3::boolean
              OR EXISTS (
                SELECT 1 FROM prj_members m WHERE m.project_id = p.id AND m.user_id = $2
                UNION ALL
                SELECT 1 FROM wrk_team_projects tp
                JOIN wrk_team_members tm ON tm.team_id = tp.team_id
                WHERE tp.project_id = p.id AND tm.user_id = $2
              )
            )
          ORDER BY p.name
          LIMIT 100`,
        [workspaceId, userId, seeAll, projectId],
      );
    }

    const parentSql = scope === 'tasks' ? 't.parent_id IS NULL' : 't.parent_id IS NOT NULL';
    return sql.query<BoardCardRow>(
      `SELECT t.id,
              t.name,
              t.description,
              t.status_id AS "statusId",
              st.name AS "statusName",
              st.code AS "statusCode",
              st.color AS "statusColor",
              $4::text AS kind,
              p.id AS "projectId",
              p.name AS "projectName",
              p.code AS "projectCode",
              t.parent_id AS "parentId",
              pr.id AS "priorityId",
              pr.name AS "priorityName",
              pr.color AS "priorityColor",
              ty.name AS "labelName",
              ty.color AS "labelColor",
              t.assignee_id AS "assigneeId",
              NULLIF(trim(coalesce(au.first_name, '') || ' ' || coalesce(au.last_name, '')), '') AS "assigneeName",
              t.start_on::text AS "startOn",
              t.due_on::text AS "dueOn",
              t.estimate_minutes AS "estimateMinutes",
              (
                SELECT count(*)::int FROM prj_tasks c
                 WHERE c.parent_id = t.id AND c.deleted_at IS NULL
              ) AS "childCount",
              (
                SELECT count(*)::int
                  FROM prj_tasks c
                  JOIN cfg_options cs ON cs.id = c.status_id
                 WHERE c.parent_id = t.id AND c.deleted_at IS NULL AND cs.code = 'completed'
              ) AS "childDone",
              (SELECT count(*)::int FROM prj_task_checks ck WHERE ck.task_id = t.id) AS "checkCount",
              (SELECT count(*)::int FROM prj_task_checks ck WHERE ck.task_id = t.id AND ck.done) AS "checkDone"
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id
         JOIN cfg_options st ON st.id = t.status_id
         JOIN cfg_options pr ON pr.id = t.priority_id
         JOIN cfg_options ty ON ty.id = t.task_type_id
         LEFT JOIN core_users au ON au.id = t.assignee_id
        WHERE p.workspace_id = $1
          AND p.deleted_at IS NULL
          AND t.deleted_at IS NULL
          AND ${parentSql}
          AND ($5::uuid IS NULL OR p.id = $5)
          AND ($6::uuid IS NULL OR t.parent_id = $6)
          AND (
            $3::boolean
            OR EXISTS (
              SELECT 1 FROM prj_members m WHERE m.project_id = p.id AND m.user_id = $2
              UNION ALL
              SELECT 1 FROM wrk_team_projects tp
              JOIN wrk_team_members tm ON tm.team_id = tp.team_id
              WHERE tp.project_id = p.id AND tm.user_id = $2
            )
          )
        ORDER BY t.position, t.created_at
        LIMIT 100`,
      [workspaceId, userId, seeAll, scope, projectId, taskId],
    );
  }

  async listNotifications(
    sql: SqlExecutor,
    userId: string,
    page: PageQuery,
  ): Promise<{ items: NotificationRow[]; total: number }> {
    // const counted = await sql.query<{ total: number }>(
    //   `SELECT count(*)::int AS total FROM prj_notifications WHERE user_id = $1`,
    //   [userId],
    // );
    const total = await orm().count(ProjectNotificationRecord, { where: { userId } });
    const items = await sql.query<NotificationRow>(
      `SELECT n.id,
              n.title,
              n.body,
              n.read_at AS "readAt",
              n.created_at AS "createdAt",
              n.invitation_id AS "invitationId",
              n.team_invitation_id AS "teamInvitationId",
              COALESCE(i.status, ti.status) AS "invitationStatus",
              COALESCE(i.expires_at, ti.expires_at) AS "expiresAt",
              i.project_id AS "projectId",
              COALESCE(i.workspace_id, ti.workspace_id) AS "workspaceId",
              ti.team_id AS "teamId",
              tm.name AS "teamName",
              CASE
                WHEN n.team_invitation_id IS NOT NULL THEN 'team'
                WHEN n.invitation_id IS NOT NULL THEN 'project'
                ELSE NULL
              END AS kind
         FROM prj_notifications n
         LEFT JOIN prj_invitations i ON i.id = n.invitation_id
         LEFT JOIN wrk_team_invitations ti ON ti.id = n.team_invitation_id
         LEFT JOIN wrk_teams tm ON tm.id = ti.team_id
        WHERE n.user_id = $1
        ORDER BY n.created_at DESC
        LIMIT $2 OFFSET $3`,
      [userId, page.pageSize, page.offset],
    );
    return { items, total };
  }

  async markNotificationRead(sql: SqlExecutor, userId: string, notificationId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE prj_notifications
          SET read_at = COALESCE(read_at, now())
        WHERE id = $1
          AND user_id = $2
        RETURNING id`,
      [notificationId, userId],
    );
    return rows.length > 0;
  }

  async findInvitationForUser(
    sql: SqlExecutor,
    invitationId: string,
    userId: string,
  ): Promise<InvitationRow | null> {
    const rows = await sql.query<InvitationRow>(
      `SELECT i.id,
              i.project_id AS "projectId",
              i.workspace_id AS "workspaceId",
              i.user_id AS "userId",
              i.invited_by AS "invitedBy",
              i.role,
              i.status,
              i.expires_at AS "expiresAt",
              p.name AS "projectName",
              w.name AS "workspaceName",
              p.description,
              p.code,
              st.name AS "projectStatus",
              pr.name AS priority,
              he.name AS health,
              p.start_on::text AS "startOn",
              p.due_on::text AS "dueOn",
              dp.name AS department
         FROM prj_invitations i
         JOIN prj_projects p ON p.id = i.project_id
         JOIN core_workspaces w ON w.id = i.workspace_id
         ${PROJECT_JOINS}
        WHERE i.id = $1
          AND i.user_id = $2`,
      [invitationId, userId],
    );
    return rows[0] ?? null;
  }

  async findInvitationByToken(sql: SqlExecutor, tokenHash: string): Promise<InvitationRow | null> {
    const rows = await sql.query<InvitationRow>(
      `SELECT i.id,
              i.project_id AS "projectId",
              i.workspace_id AS "workspaceId",
              i.user_id AS "userId",
              i.invited_by AS "invitedBy",
              i.role,
              i.status,
              i.expires_at AS "expiresAt",
              p.name AS "projectName",
              w.name AS "workspaceName",
              p.description,
              p.code,
              st.name AS "projectStatus",
              pr.name AS priority,
              he.name AS health,
              p.start_on::text AS "startOn",
              p.due_on::text AS "dueOn",
              dp.name AS department
         FROM prj_invitations i
         JOIN prj_projects p ON p.id = i.project_id
         JOIN core_workspaces w ON w.id = i.workspace_id
         ${PROJECT_JOINS}
        WHERE i.token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  async decideIfPending(
    sql: SqlExecutor,
    invitationId: string,
    status: 'accepted' | 'declined',
  ): Promise<InvitationRow | null> {
    const rows = await sql.query<InvitationRow>(
      `UPDATE prj_invitations i
          SET status = $2,
              decided_at = now()
         FROM prj_projects p
         JOIN core_workspaces w ON w.id = p.workspace_id
         JOIN cfg_options st ON st.id = p.status_id
         JOIN cfg_options pr ON pr.id = p.priority_id
         JOIN cfg_options he ON he.id = p.health_id
         LEFT JOIN cfg_options dp ON dp.id = p.department_id
        WHERE i.id = $1
          AND i.status = 'pending'
          AND i.expires_at > now()
          AND p.id = i.project_id
          AND w.id = i.workspace_id
        RETURNING i.id,
                  i.project_id AS "projectId",
                  i.workspace_id AS "workspaceId",
                  i.user_id AS "userId",
                  i.invited_by AS "invitedBy",
                  i.role,
                  i.status,
                  i.expires_at AS "expiresAt",
                  p.name AS "projectName",
                  w.name AS "workspaceName",
                  p.description,
                  p.code,
                  st.name AS "projectStatus",
                  pr.name AS priority,
                  he.name AS health,
                  p.start_on::text AS "startOn",
                  p.due_on::text AS "dueOn",
                  dp.name AS department`,
      [invitationId, status],
    );
    return rows[0] ?? null;
  }
}
