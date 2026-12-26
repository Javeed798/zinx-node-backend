import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { SupplyAccess, SupplyScope } from '../supply/access.js';
import { auditOf } from '../supply/context.js';
import type { Actor } from '../types/actor.js';

export const MFG_SLUGS = {
  dashboard: 'manufacturing.dashboard',
  orders: 'manufacturing.orders',
  planning: 'manufacturing.planning',
  boms: 'manufacturing.boms',
  workCenters: 'manufacturing.work-centers',
  shopFloor: 'manufacturing.shop-floor',
  schedule: 'manufacturing.schedule',
  capacity: 'manufacturing.capacity',
  subcontracting: 'manufacturing.subcontracting',
  inspectionPlans: 'manufacturing.inspection-plans',
  qualityChecks: 'manufacturing.quality-checks',
  ncr: 'manufacturing.ncr',
  changeOrders: 'manufacturing.change-orders',
  costing: 'manufacturing.costing',
  oee: 'manufacturing.oee',
  downtime: 'manufacturing.downtime',
  traceability: 'manufacturing.traceability',
  reasonCodes: 'manufacturing.reason-codes',
} as const;

export const MFG_SLUG_LIST: readonly string[] = Object.values(MFG_SLUGS);

/** Supply scope with Manufacturing levels resolved, so services can `access.can(scope, M.x, level)`. */
export function mfgScope(access: SupplyAccess, tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<SupplyScope> {
  return access.scope(tx, actor, workspaceId, slug, MFG_SLUG_LIST);
}

export const MFG_PREFIXES: Record<string, string> = {
  mfg_order: 'MO',
  mfg_bom: 'BOM',
  mfg_qc: 'QI',
  mfg_ncr: 'NCR',
  mfg_eco: 'ECO',
  mfg_sco: 'SCO',
};

/** Approval entity types Manufacturing registers with the shared approval engine. */
export const MFG_APPROVAL_TYPES = { changeOrder: 'mfg.change_order' } as const;

/** `scm_stock_ledger.source_type` for every movement a production order posts. */
export const ORDER_SOURCE = 'mfg_production_order';

/** Active (not finished) production order statuses: they hold demand for materials and supply of output. */
export const OPEN_ORDER_STATUSES = ['draft', 'released', 'in_progress'] as const;

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type MfgEntity =
  | 'mfg_work_center'
  | 'mfg_bom'
  | 'mfg_production_order'
  | 'mfg_time_log'
  | 'mfg_downtime'
  | 'mfg_reason_code'
  | 'mfg_inspection_plan'
  | 'mfg_quality_check'
  | 'mfg_ncr'
  | 'mfg_change_order'
  | 'mfg_subcontract_order'
  | 'mfg_schedule';

export function mfgAudit(
  tx: SqlExecutor,
  scope: SupplyScope,
  entity: MfgEntity,
  entityId: string,
  action: string,
  data: Record<string, unknown> = {},
  ref: string | null = null,
) {
  return auditOf(tx, scope, entity, entityId, action, data, ref);
}

/** Frontend deep link into a Manufacturing page; `?open=<id>` opens the record's sheet. */
export function mfgLink(scope: Pick<SupplyScope, 'organizationId' | 'workspaceId'>, path: string): string {
  return `/org/${scope.organizationId}/w/${scope.workspaceId}/manufacturing/${path.replace(/^\//, '')}`;
}

/** Re-derives an order's operation cost from logged time plus subcontract charges. */
export async function recostOrderOperations(tx: SqlExecutor, orderId: string): Promise<number> {
  const [row] = await tx.query<{ cost: number }>(
    `UPDATE mfg_production_orders o SET operation_cost = round(
        coalesce((SELECT sum(op.actual_minutes / 60 * op.cost_per_hour) FROM mfg_order_operations op WHERE op.order_id = o.id), 0)
      + coalesce((SELECT sum(s.charge_total) FROM mfg_subcontract_orders s WHERE s.order_id = o.id AND s.status <> 'cancelled'), 0), 2),
        updated_at = now()
      WHERE o.id = $1 RETURNING operation_cost::float AS cost`,
    [orderId],
  );
  return row?.cost ?? 0;
}
