import { randomUUID } from 'node:crypto';

import { AuthorizationError } from '../errors/authorization-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import type { Actor } from '../types/actor.js';
import { type AuditActor, randomToken, SUPPLY_SLUGS } from './common.js';

export type SupplySettings = {
  baseCurrency: string;
  valuationMethod: 'fifo' | 'weighted_average' | 'standard';
  allowNegativeStock: boolean;
  requireInspection: boolean;
  qtyTolerancePct: number;
  priceTolerancePct: number;
  reservationTtlDays: number;
  budgetControl: 'none' | 'warn' | 'block';
  vendorRegistrationKey: string;
  vendorRegistrationOpen: boolean;
  prefixes: Record<string, string>;
  extra: Record<string, unknown>;
};

export type SupplyScope = PeopleScope & {
  readonly actor: Actor;
  readonly levels: Readonly<Record<string, number>>;
  readonly settings: SupplySettings;
  readonly auditActor: AuditActor;
};

const DEFAULT_UOMS: readonly [string, string, string, number][] = [
  ['EA', 'Each', 'count', 0],
  ['PCS', 'Pieces', 'count', 0],
  ['BOX', 'Box', 'count', 0],
  ['PACK', 'Pack', 'count', 0],
  ['SET', 'Set', 'count', 0],
  ['KG', 'Kilogram', 'weight', 3],
  ['G', 'Gram', 'weight', 2],
  ['L', 'Litre', 'volume', 3],
  ['ML', 'Millilitre', 'volume', 1],
  ['M', 'Metre', 'length', 2],
  ['HR', 'Hour', 'time', 2],
];

export const DEFAULT_AUTOMATION_RULES: readonly { key: string; name: string; description: string; config: Record<string, unknown> }[] = [
  { key: 'reorder', name: 'Low stock reorder suggestions', description: 'Suggest replenishment when available stock falls to the reorder level; optionally raise a draft requisition.', config: { autoRequisition: false } },
  { key: 'reservation_expiry', name: 'Release expired reservations', description: 'Release stock reservations that passed their expiry date.', config: {} },
  { key: 'warranty_expiry', name: 'Warranty expiry reminders', description: 'Notify asset managers before asset warranties expire.', config: { daysBefore: [30, 7] } },
  { key: 'contract_renewal', name: 'Contract renewal reminders', description: 'Notify contract owners before renewal or end dates.', config: { daysBefore: [60, 30, 7] } },
  { key: 'license_renewal', name: 'License renewal reminders', description: 'Notify IT admins before software licenses expire.', config: { daysBefore: [30, 7] } },
  { key: 'maintenance_due', name: 'Preventive maintenance', description: 'Create maintenance work orders when a plan comes due.', config: { daysAhead: 3 } },
  { key: 'po_overdue', name: 'Overdue delivery follow-up', description: 'Notify buyers when expected deliveries are overdue.', config: {} },
  { key: 'invoice_due', name: 'Invoice due reminders', description: 'Notify finance about approved invoices that are due soon.', config: { daysBefore: [7, 1] } },
  { key: 'vendor_documents', name: 'Vendor document expiry', description: 'Flag expired vendor compliance documents.', config: { daysBefore: [30] } },
  { key: 'expiry_stock', name: 'Expiring batches', description: 'Notify inventory managers about batches nearing expiry.', config: { daysBefore: [30] } },
  { key: 'recurring_requisitions', name: 'Recurring requisitions', description: 'Raise the next requisition for recurring requests.', config: {} },
  { key: 'depreciation', name: 'Monthly depreciation', description: 'Post monthly depreciation for active assets.', config: {} },
  { key: 'vendor_scores', name: 'Vendor scorecards', description: 'Recompute vendor performance scores nightly.', config: {} },
  { key: 'demand_planning', name: 'Weekly demand planning', description: 'Re-forecast demand and refresh the replenishment plan every week.', config: {} },
  { key: 'cycle_counts', name: 'Cycle count scheduling', description: 'Open the next ABC cycle counts for warehouses with an active counting program.', config: {} },
  { key: 'internal_replenishment', name: 'Internal replenishment', description: 'Raise draft transfers when a warehouse falls below its min/max rule.', config: { autoSubmit: false } },
  { key: 'warehouse_tasks', name: 'Warehouse task generation', description: 'Queue putaway tasks for stock waiting in receiving bays and replenishment tasks for pick bins at their minimum.', config: {} },
  { key: 'shipment_late', name: 'Late shipment alerts', description: 'Notify buyers and receiving when an inbound shipment passes its ETA.', config: {} },
];

const ensured = new Set<string>();

export async function ensureSupplyDefaults(tx: SqlExecutor, organizationId: string, workspaceId: string): Promise<void> {
  await tx.query(
    `INSERT INTO scm_settings (workspace_id, organization_id, vendor_registration_key)
     VALUES ($1, $2, $3) ON CONFLICT (workspace_id) DO NOTHING`,
    [workspaceId, organizationId, randomToken().slice(0, 24)],
  );
  for (const [code, name, dimension, decimals] of DEFAULT_UOMS) {
    await tx.query(
      `INSERT INTO scm_uoms (id, workspace_id, code, name, dimension, decimals)
       SELECT $1, $2, $3, $4, $5, $6
        WHERE NOT EXISTS (SELECT 1 FROM scm_uoms WHERE workspace_id = $2 AND lower(code) = lower($3))`,
      [randomUUID(), workspaceId, code, name, dimension, decimals],
    );
  }
  for (const rule of DEFAULT_AUTOMATION_RULES) {
    await tx.query(
      `INSERT INTO scm_automation_rules (id, workspace_id, rule_key, name, description, config)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id, rule_key) DO NOTHING`,
      [randomUUID(), workspaceId, rule.key, rule.name, rule.description, JSON.stringify(rule.config)],
    );
  }
}

export async function loadSettings(tx: SqlExecutor, workspaceId: string): Promise<SupplySettings> {
  const rows = await tx.query<SupplySettings>(
    `SELECT base_currency AS "baseCurrency", valuation_method AS "valuationMethod",
            allow_negative_stock AS "allowNegativeStock", require_inspection AS "requireInspection",
            qty_tolerance_pct::float AS "qtyTolerancePct", price_tolerance_pct::float AS "priceTolerancePct",
            reservation_ttl_days AS "reservationTtlDays", budget_control AS "budgetControl",
            vendor_registration_key AS "vendorRegistrationKey", vendor_registration_open AS "vendorRegistrationOpen",
            prefixes, extra
       FROM scm_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  const row = rows[0];
  if (!row) {
    return {
      baseCurrency: 'USD', valuationMethod: 'weighted_average', allowNegativeStock: false, requireInspection: false,
      qtyTolerancePct: 0, priceTolerancePct: 2, reservationTtlDays: 14, budgetControl: 'warn',
      vendorRegistrationKey: '', vendorRegistrationOpen: false, prefixes: {}, extra: {},
    };
  }
  return { ...row, prefixes: row.prefixes ?? {}, extra: row.extra ?? {} };
}

/**
 * Supply Chain authorization on top of `PeopleAccess` (which already rejects
 * non-members, other organizations and vendor portal accounts).
 * Route gates enforce the minimum per slug; services use `require`/`can` for
 * row-level and capability checks (posting stock, paying, overriding matches).
 */
export class SupplyAccess {
  constructor(
    private readonly people: PeopleAccess,
    private readonly permissions: PermissionService,
    private readonly sql: UnitOfWork,
  ) {}

  /** `extraSlugs` resolves levels for other products' slugs too (Manufacturing reuses this scope). */
  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string, extraSlugs: readonly string[] = []): Promise<SupplyScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    const all = base.privileged ? {} : await this.permissions.levelsForUser(actor);
    const levels: Record<string, number> = {};
    for (const value of [...Object.values(SUPPLY_SLUGS), ...extraSlugs]) {
      levels[value] = base.privileged ? AccessLevel.ALL : (all[value] ?? 0);
    }
    await this.ensureDefaults(base.organizationId, workspaceId);
    const settings = await loadSettings(tx, workspaceId);
    return { ...base, actor, levels, settings, auditActor: { type: 'user', id: actor.userId } };
  }

  async ensureDefaults(organizationId: string, workspaceId: string): Promise<void> {
    if (ensured.has(workspaceId)) return;
    await this.sql.run((tx) => ensureSupplyDefaults(tx, organizationId, workspaceId));
    ensured.add(workspaceId);
  }

  level(scope: SupplyScope, slug: string): number {
    return scope.privileged ? AccessLevel.ALL : (scope.levels[slug] ?? 0);
  }

  can(scope: SupplyScope, slug: string, minimum: number): boolean {
    return this.level(scope, slug) >= minimum;
  }

  require(scope: SupplyScope, slug: string, minimum: number, message = 'You do not have permission for this action'): void {
    if (!this.can(scope, slug, minimum)) throw new AuthorizationError('SUPPLY_FORBIDDEN', message);
  }

  /** Read access through any of several modules (e.g. warehouses are pickable from stock, receiving and requests). */
  requireAny(scope: SupplyScope, slugs: readonly string[], minimum: number = AccessLevel.READ, message = 'You do not have access to this information'): void {
    if (!slugs.some((slug) => this.can(scope, slug, minimum))) throw new AuthorizationError('SUPPLY_FORBIDDEN', message);
  }

  canSeeCost(scope: SupplyScope): boolean {
    return this.can(scope, SUPPLY_SLUGS.capCostView, AccessLevel.READ) || this.can(scope, SUPPLY_SLUGS.budgets, AccessLevel.READ);
  }

  pageUrl(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>, path: string): string {
    return `/org/${scope.organizationId}/w/${scope.workspaceId}/supply/${path.replace(/^\//, '')}`;
  }

  essUrl(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>): string {
    return `/org/${scope.organizationId}/w/${scope.workspaceId}/people/resources`;
  }
}
