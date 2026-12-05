import { AuthorizationError } from '../../errors/authorization-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PermissionService } from '../../rbac/permission-service.js';
import type { Actor } from '../../types/actor.js';

/**
 * Who is asking, inside which workspace, with what People rights.
 * Built once per request by `PeopleAccess.scope` and passed to repositories.
 */
export type PeopleScope = {
  readonly userId: string;
  readonly organizationId: string;
  readonly workspaceId: string;
  /** Super user, org admin, or workspace admin. */
  readonly privileged: boolean;
  /** Effective level on the module slug the route was gated with. */
  readonly level: number;
  /** Can administer this module (privileged, or UPDATE on the module slug). */
  readonly isHr: boolean;
  /** The caller's own employee row in this workspace, if one exists. */
  readonly selfEmployeeId: string | null;
};

type ScopeRow = {
  organizationId: string;
  sameOrganization: boolean;
  memberRole: string | null;
  employeeId: string | null;
};

/**
 * Single choke point for People authorization. Fixes the `entire` habit of
 * treating "workspace member" as "may do anything": every service asks for a
 * scope, then states what it needs (`requireHr`, `requireLevel`, self checks).
 */
export class PeopleAccess {
  constructor(private readonly permissions: PermissionService) {}

  async scope(
    tx: SqlExecutor,
    actor: Actor,
    workspaceId: string,
    slug: string,
  ): Promise<PeopleScope> {
    const rows = await tx.query<ScopeRow>(
      `SELECT w.organization_id AS "organizationId",
              (u.organization_id IS NOT NULL AND u.organization_id = w.organization_id) AS "sameOrganization",
              m.role AS "memberRole",
              e.id AS "employeeId"
         FROM core_workspaces w
         JOIN core_users u ON u.id = $2 AND u.deleted_at IS NULL
         LEFT JOIN core_members m
           ON m.workspace_id = w.id AND m.user_id = u.id AND m.deleted_at IS NULL
         LEFT JOIN peo_employees e
           ON e.workspace_id = w.id AND e.user_id = u.id AND e.deleted_at IS NULL
        WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workspaceId, actor.userId],
    );
    const row = rows[0];
    if (row === undefined) throw new NotFoundError('Workspace', workspaceId);

    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);

    const level = await this.permissions.levelFor(actor, slug);
    return {
      userId: actor.userId,
      organizationId: row.organizationId,
      workspaceId,
      privileged,
      level,
      isHr: privileged || level >= AccessLevel.UPDATE,
      selfEmployeeId: row.employeeId,
    };
  }

  /** HR-only action (policies, templates, approvals of others, salary view...). */
  requireHr(scope: PeopleScope, message = 'This action is limited to HR'): void {
    if (!scope.isHr) throw new AuthorizationError('PEOPLE_HR_ONLY', message);
  }

  requireLevel(scope: PeopleScope, minimum: number, message = 'Not allowed'): void {
    if (!scope.privileged && scope.level < minimum) {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', message);
    }
  }

  /** The caller must have an employee profile (self-service features). */
  requireSelf(scope: PeopleScope): string {
    if (scope.selfEmployeeId === null) {
      throw new AuthorizationError(
        'NO_EMPLOYEE_PROFILE',
        'You do not have an employee profile in this workspace yet. Ask HR to add you.',
      );
    }
    return scope.selfEmployeeId;
  }

  /** HR, or the caller is acting on their own employee row. */
  requireHrOrSelf(scope: PeopleScope, employeeId: string): void {
    if (scope.isHr || scope.selfEmployeeId === employeeId) return;
    throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only act on your own records');
  }
}
