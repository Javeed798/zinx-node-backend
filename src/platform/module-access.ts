import { AuthorizationError } from '../errors/authorization-error.js';
import type { SqlExecutor } from './sql/sql-session.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import type { Actor } from '../types/actor.js';

export type ModuleScope = PeopleScope & { readonly actor: Actor; readonly levels: Readonly<Record<string, number>> };

/** Shared RBAC helper for the expansion products. */
export class ModuleAccess {
  constructor(
    private readonly people: PeopleAccess,
    private readonly permissions: PermissionService,
    private readonly slugs: readonly string[],
    private readonly forbidden: string,
  ) {}

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<ModuleScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    const all = base.privileged ? {} : await this.permissions.levelsForUser(actor);
    const levels: Record<string, number> = {};
    for (const value of this.slugs) levels[value] = base.privileged ? AccessLevel.ALL : (all[value] ?? 0);
    return { ...base, actor, levels };
  }

  can(scope: ModuleScope, slug: string, minimum: number): boolean {
    return scope.privileged || (scope.levels[slug] ?? 0) >= minimum;
  }

  require(scope: ModuleScope, slug: string, minimum: number, message = 'You do not have permission for this action'): void {
    if (!this.can(scope, slug, minimum)) throw new AuthorizationError(this.forbidden, message);
  }
}

export async function requireProductOrOpen(
  tx: SqlExecutor,
  workspaceId: string,
  productKey: string,
  missing: string,
): Promise<void> {
  const { NotFoundError } = await import('../errors/not-found-error.js');
  const { AuthorizationError } = await import('../errors/authorization-error.js');
  const { subscriptionIsLive } = await import('../billing/lifecycle.js');
  const workspace = await workspaceById(tx, workspaceId);
  const subs = await tx.query<{
    status: string;
    planId: string;
    trialEndsAt: string | null;
    currentPeriodEnd: string | null;
    graceEndsAt: string | null;
    complimentaryUntil: string | null;
  }>(
    `SELECT status, plan_id AS "planId", trial_ends_at AS "trialEndsAt", current_period_end AS "currentPeriodEnd",
            grace_ends_at AS "graceEndsAt", complimentary_until AS "complimentaryUntil"
       FROM billing_subscriptions WHERE organization_id = $1`,
    [workspace.organizationId],
  );
  const sub = subs[0];
  if (!sub || !subscriptionIsLive(sub)) {
    throw new AuthorizationError('SUBSCRIPTION_REQUIRED', 'Subscribe to a plan to keep using this organization');
  }
  const licensed = await tx.query(
    `SELECT 1 FROM billing_plan_products WHERE plan_id = $1 AND product_key = $2 LIMIT 1`,
    [sub.planId, productKey],
  );
  if (!licensed.length) throw new NotFoundError(missing);
  const hit = await tx.query(
    `SELECT 1 FROM core_workspace_products WHERE workspace_id = $1 AND product_key = $2 LIMIT 1`,
    [workspaceId, productKey],
  );
  if (!hit.length) throw new NotFoundError(missing);
}

export async function workspaceById(tx: SqlExecutor, workspaceId: string) {
  const { NotFoundError } = await import('../errors/not-found-error.js');
  const rows = await tx.query<{ workspaceId: string; organizationId: string; name: string; slug: string }>(
    `SELECT id AS "workspaceId", organization_id AS "organizationId", name, slug
       FROM core_workspaces WHERE id = $1 AND deleted_at IS NULL`,
    [workspaceId],
  );
  const row = rows[0];
  if (!row?.organizationId) throw new NotFoundError('Workspace');
  return row;
}
