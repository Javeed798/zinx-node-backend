import type { ApprovalEngine } from '../approvals/engine.js';
import type { Logger } from '../common/logger.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PeopleFileStore } from '../services/people/file-store.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import type { SupplyAccess, SupplyScope } from './access.js';
import { audit } from './common.js';
import type { IntegrationRegistry } from './integrations.js';
import type { StockLedger } from './ledger.js';

export type AppEventSink = (workspaceId: string, eventKey: string, payload: Record<string, unknown>) => void;

/** Everything a Supply Chain service needs; built once in `composition.ts`. */
export type SupplyContext = {
  sql: UnitOfWork;
  access: SupplyAccess;
  ledger: StockLedger;
  approvals: ApprovalEngine;
  notifier: PeopleNotifier;
  files: PeopleFileStore;
  mailer: Mailer;
  logger: Logger;
  integrations: IntegrationRegistry;
  frontendUrl: string;
  emit: AppEventSink;
};

export function auditOf(
  tx: SqlExecutor,
  scope: SupplyScope,
  entity: string,
  entityId: string | null,
  action: string,
  data: Record<string, unknown> = {},
  entityRef: string | null = null,
) {
  return audit(tx, {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actor: scope.auditActor,
    entity,
    entityId,
    entityRef,
    action,
    data,
  });
}

/** Recipients holding at least `level` on a slug in the workspace (plus workspace admins). */
export async function holdersOf(tx: SqlExecutor, workspaceId: string, slug: string, level = 500): Promise<string[]> {
  const rows = await tx.query<{ userId: string }>(
    `SELECT DISTINCT m.user_id AS "userId" FROM core_members m
       JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
      WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND (
        m.role = 'admin'
        OR EXISTS (SELECT 1 FROM core_user_roles ur JOIN core_role_nav_grants g ON g.role_id = ur.role_id JOIN core_roles rl ON rl.id = g.role_id AND rl.deleted_at IS NULL
                     JOIN core_nav_nodes n ON n.id = g.nav_node_id AND n.deleted_at IS NULL
                    WHERE ur.user_id = m.user_id AND n.slug = $2 AND g.level >= $3)
        OR EXISTS (SELECT 1 FROM core_user_nav_grants g JOIN core_nav_nodes n ON n.id = g.nav_node_id AND n.deleted_at IS NULL
                    WHERE g.user_id = m.user_id AND n.slug = $2 AND g.level >= $3))`,
    [workspaceId, slug, level],
  );
  return rows.map((r) => r.userId);
}

export async function employeeUserId(tx: SqlExecutor, employeeId: string | null): Promise<string | null> {
  if (!employeeId) return null;
  const rows = await tx.query<{ userId: string | null }>(`SELECT user_id AS "userId" FROM peo_employees WHERE id = $1`, [employeeId]);
  return rows[0]?.userId ?? null;
}

export function pageLink(organizationId: string, workspaceId: string, path: string): string {
  return `/org/${organizationId}/w/${workspaceId}/supply/${path.replace(/^\//, '')}`;
}
