import { AuthorizationError } from '../errors/authorization-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import { audit } from '../supply/common.js';
import type { Actor } from '../types/actor.js';

export const SVC_SLUGS = {
  dashboard: 'service.dashboard',
  tickets: 'service.tickets',
  slas: 'service.slas',
  knowledge: 'service.knowledge',
  billing: 'service.billing',
  portal: 'service.portal',
  email: 'service.email',
  chat: 'service.chat',
  csat: 'service.csat',
  field: 'service.field',
  fieldTech: 'service.field-tech',
  warranties: 'service.warranties',
} as const;

export const SVC_PREFIXES: Record<string, string> = {
  svc_ticket: 'TKT',
  fsm_work_order: 'FSM',
  wty_record: 'WTY',
  wty_claim: 'CLM',
  wty_contract: 'SCT',
};

export const WORK_ORDER_STATUSES = ['draft', 'scheduled', 'dispatched', 'in_progress', 'completed', 'cancelled'] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

export const TICKET_STATUSES = ['new', 'open', 'pending', 'resolved', 'closed'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const CHANNELS = ['email', 'phone', 'portal', 'chat', 'walk_in', 'other'] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];

/** Statuses where the ticket is still waiting on the service team. */
export const ACTIVE_STATUSES: readonly TicketStatus[] = ['new', 'open', 'pending'];

/** Minutes per priority used when a workspace has no SLA policy yet. */
export const DEFAULT_TARGETS: Record<Priority, { firstResponse: number; resolution: number }> = {
  urgent: { firstResponse: 60, resolution: 4 * 60 },
  high: { firstResponse: 4 * 60, resolution: 24 * 60 },
  normal: { firstResponse: 8 * 60, resolution: 3 * 24 * 60 },
  low: { firstResponse: 24 * 60, resolution: 7 * 24 * 60 },
};

/**
 * The resolution clock stops while a ticket is pending on the customer, so "now" for a
 * paused ticket is the moment it was paused.
 */
export const CLOCK_SQL = (t: string) => `coalesce(${t}.paused_at, now())`;

/** `ok` | `at_risk` (under 25% of the window left) | `breached` | `met` | `missed` | null (no target). */
export const RESPONSE_SLA_SQL = (t: string) => `CASE
    WHEN ${t}.first_response_due_at IS NULL THEN NULL
    WHEN ${t}.first_responded_at IS NOT NULL THEN CASE WHEN ${t}.first_responded_at <= ${t}.first_response_due_at THEN 'met' ELSE 'missed' END
    WHEN ${t}.status IN ('resolved','closed') THEN NULL
    WHEN now() > ${t}.first_response_due_at THEN 'breached'
    WHEN now() > ${t}.first_response_due_at - (${t}.first_response_due_at - ${t}.created_at) / 4 THEN 'at_risk'
    ELSE 'ok' END`;

export const RESOLUTION_SLA_SQL = (t: string) => `CASE
    WHEN ${t}.resolution_due_at IS NULL THEN NULL
    WHEN ${t}.resolved_at IS NOT NULL THEN CASE WHEN ${t}.resolved_at <= ${t}.resolution_due_at THEN 'met' ELSE 'missed' END
    WHEN ${CLOCK_SQL(t)} > ${t}.resolution_due_at THEN 'breached'
    WHEN ${CLOCK_SQL(t)} > ${t}.resolution_due_at - (${t}.resolution_due_at - ${t}.created_at) / 4 THEN 'at_risk'
    ELSE 'ok' END`;

export const USER_NAME_SQL = (u: string) => `nullif(trim(concat_ws(' ', ${u}.first_name, ${u}.last_name)), '')`;

export type ServiceScope = PeopleScope & { readonly actor: Actor; readonly levels: Readonly<Record<string, number>> };

/** Workspace membership (via `PeopleAccess`) plus the caller's level on every Service slug. */
export class ServiceAccess {
  constructor(
    private readonly people: PeopleAccess,
    private readonly permissions: PermissionService,
  ) {}

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<ServiceScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    const all = base.privileged ? {} : await this.permissions.levelsForUser(actor);
    const levels: Record<string, number> = {};
    for (const value of Object.values(SVC_SLUGS)) levels[value] = base.privileged ? AccessLevel.ALL : (all[value] ?? 0);
    return { ...base, actor, levels };
  }

  can(scope: ServiceScope, slug: string, minimum: number): boolean {
    return scope.privileged || (scope.levels[slug] ?? 0) >= minimum;
  }

  require(scope: ServiceScope, slug: string, minimum: number, message = 'You do not have permission for this action'): void {
    if (!this.can(scope, slug, minimum)) throw new AuthorizationError('SERVICE_FORBIDDEN', message);
  }
}

export function svcAudit(
  tx: SqlExecutor,
  scope: ServiceScope,
  entity: 'svc_ticket' | 'svc_sla_policy' | 'svc_kb_article' | 'fsm_work_order' | 'fsm_technician' | 'wty_record' | 'wty_claim' | 'wty_contract',
  entityId: string,
  action: string,
  data: Record<string, unknown> = {},
  ref: string | null = null,
) {
  return audit(tx, {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actor: { type: 'user', id: scope.userId },
    entity,
    entityId,
    entityRef: ref,
    action,
    data,
  });
}

export function textList(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.map((v) => v.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
}
