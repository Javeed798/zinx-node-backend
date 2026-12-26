import { randomBytes, randomUUID } from 'node:crypto';

import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export { hashToken, randomToken } from '../security/token-hash.js';

export const SUPPLY_SLUGS = {
  dashboard: 'supply.dashboard',
  approvals: 'supply.approvals',
  scanner: 'supply.scanner',
  analytics: 'supply.analytics',
  items: 'supply.items',
  stock: 'supply.stock',
  adjustments: 'supply.adjustments',
  counts: 'supply.counts',
  reservations: 'supply.reservations',
  warehouses: 'supply.warehouses',
  transfers: 'supply.transfers',
  fulfillment: 'supply.fulfillment',
  requisitions: 'supply.requisitions',
  rfqs: 'supply.rfqs',
  purchaseOrders: 'supply.purchase-orders',
  receiving: 'supply.receiving',
  returns: 'supply.returns',
  vendors: 'supply.vendors',
  contracts: 'supply.contracts',
  assets: 'supply.assets',
  licenses: 'supply.licenses',
  maintenance: 'supply.maintenance',
  budgets: 'supply.budgets',
  invoices: 'supply.invoices',
  paymentRuns: 'supply.payment-runs',
  unbilled: 'supply.unbilled',
  supplierQuality: 'supply.supplier-quality',
  spendAnalytics: 'supply.spend.analytics',
  warehouseTasks: 'supply.warehouse-tasks',
  crossDock: 'supply.cross-dock',
  automation: 'supply.automation',
  settings: 'supply.settings',
  forecast: 'supply.forecast',
  replenishment: 'supply.replenishment',
  inventoryAnalysis: 'supply.inventory-analysis',
  priceLists: 'supply.price-lists',
  agreements: 'supply.agreements',
  shipments: 'supply.shipments',
  landedCosts: 'supply.landed-costs',
  stockCard: 'supply.stock-card',
  valuation: 'supply.valuation',
  stockHealth: 'supply.stock-health',
  cycleCounting: 'supply.cycle-counting',
  unitsVariants: 'supply.units-variants',
  kits: 'supply.kits',
  putawayRules: 'supply.putaway',
  internalReplenishment: 'supply.internal-replenishment',
  myResources: 'people.my-resources',
  capStockPost: 'supply.cap.stock-post',
  capVendorApprove: 'supply.cap.vendor-approve',
  capPayments: 'supply.cap.payments',
  capMatchOverride: 'supply.cap.match-override',
  capAssetDispose: 'supply.cap.asset-dispose',
  capCostView: 'supply.cap.cost-view',
} as const;

export type SupplySlug = (typeof SUPPLY_SLUGS)[keyof typeof SUPPLY_SLUGS];

/** Approval entity types handled by the core approval engine. */
export const APPROVAL_TYPES = {
  requisition: 'scm.requisition',
  purchaseOrder: 'scm.purchase_order',
  vendor: 'scm.vendor',
  adjustment: 'scm.stock_adjustment',
  transfer: 'scm.stock_transfer',
  purchaseReturn: 'scm.purchase_return',
  invoice: 'scm.vendor_invoice',
  assetAssignment: 'scm.asset_assignment',
  disposal: 'scm.asset_disposal',
  maintenance: 'scm.maintenance',
  contract: 'scm.contract',
  agreement: 'scm.purchase_agreement',
} as const;

export const DOC_PREFIXES: Record<string, string> = {
  requisition: 'PR',
  rfq: 'RFQ',
  purchase_order: 'PO',
  goods_receipt: 'GRN',
  inspection: 'QC',
  purchase_return: 'RTV',
  adjustment: 'ADJ',
  transfer: 'TRF',
  count: 'CNT',
  issue: 'ISS',
  reservation: 'RSV',
  invoice: 'VINV',
  payment: 'PAY',
  payment_run: 'PRUN',
  supplier_car: 'SCAR',
  warehouse_task: 'WT',
  contract: 'CTR',
  incident: 'INC',
  maintenance: 'MWO',
  disposal: 'DSP',
  asset_audit: 'AAU',
  asset: 'AST',
  vendor: 'VEN',
  planning_run: 'PLN',
  price_list: 'PL',
  agreement: 'BPA',
  shipment: 'ASN',
  landed_cost: 'LCV',
  kit_build: 'KIT',
};

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function qrToken(): string {
  return randomBytes(12).toString('base64url');
}

/** Money / quantity rounding kept in one place so totals match the database numerics. */
/** `%term%` for ILIKE with the user's `%`, `_` and `\` matched literally. */
export function contains(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function qty(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

export function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDaysIso(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Gap-free, per-organization document numbers. The row lock on
 * `scm_sequences` serialises concurrent callers, and the per-org unique
 * indexes on every document table are the last line of defence.
 */
export async function nextNumber(
  tx: SqlExecutor,
  organizationId: string,
  docType: keyof typeof DOC_PREFIXES | string,
  prefixes: Record<string, string> = {},
): Promise<string> {
  const rows = await tx.query<{ value: string }>(
    `INSERT INTO scm_sequences (organization_id, doc_type, next_value) VALUES ($1, $2, 2)
     ON CONFLICT (organization_id, doc_type) DO UPDATE SET next_value = scm_sequences.next_value + 1, updated_at = now()
     RETURNING (next_value - 1)::text AS value`,
    [organizationId, docType],
  );
  const value = Number(rows[0]?.value ?? 1);
  const prefix = prefixes[docType] ?? DOC_PREFIXES[docType] ?? docType.toUpperCase();
  const year = new Date().getUTCFullYear();
  return `${prefix}-${year}-${String(value).padStart(5, '0')}`;
}

export type AuditActor = { type: 'user' | 'vendor' | 'system'; id: string | null };

/** Append-only audit trail for every Supply Chain mutation (the table rejects UPDATE/DELETE). */
export async function audit(
  tx: SqlExecutor,
  entry: {
    organizationId: string | null;
    workspaceId: string;
    actor: AuditActor;
    entity: string;
    entityId: string | null;
    entityRef?: string | null;
    action: string;
    data?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO scm_audit_log (id, organization_id, workspace_id, actor_type, actor_id, entity, entity_id, entity_ref, action, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      randomUUID(), entry.organizationId, entry.workspaceId, entry.actor.type, entry.actor.id, entry.entity,
      entry.entityId, entry.entityRef ?? null, entry.action, json(entry.data ?? {}),
    ],
  );
}

export type Page = { page: number; pageSize: number; offset: number };

export function pageFrom(query: { page?: number | undefined; pageSize?: number | undefined }): Page {
  const pageSize = [20, 25, 50, 100].includes(query.pageSize ?? 0) ? (query.pageSize as number) : 25;
  const page = Math.max(1, query.page ?? 1);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function paged<T>(items: T[], total: number, page: Page) {
  return { items, total, page: page.page, pageSize: page.pageSize, pageCount: Math.max(1, Math.ceil(total / page.pageSize)) };
}

/** Builds `$n` placeholders while collecting params, for dynamic WHERE clauses. */
export class Params {
  readonly values: unknown[] = [];
  constructor(initial: unknown[] = []) {
    this.values.push(...initial);
  }
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export function requireRows<T>(rows: T[], field: string, message: string): T {
  const row = rows[0];
  if (row === undefined) throw new ValidationError({ [field]: message });
  return row;
}

export async function userName(tx: SqlExecutor, userId: string | null): Promise<string> {
  if (!userId) return 'System';
  const rows = await tx.query<{ name: string }>(
    `SELECT trim(concat_ws(' ', first_name, last_name)) AS name FROM core_users WHERE id = $1`,
    [userId],
  );
  return rows[0]?.name || 'Team member';
}
