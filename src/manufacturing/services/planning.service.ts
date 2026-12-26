import { z } from 'zod';

import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess } from '../../supply/access.js';
import { RESERVED_SQL, STOCK_LINE_SQL, TARGET_SQL } from '../../sales/services/orders.service.js';
import { addDaysIso, money, qty, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, MFG_SLUGS as M, ORDER_SOURCE } from '../common.js';
import { CostModel } from './engineering.service.js';
import type { ProductionService } from './production.service.js';

export const planningQuery = z.object({ includeAll: z.enum(['true', 'false']).optional() });
export const planOrdersBody = z.object({
  release: z.boolean().default(false),
  lines: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.coerce.number().gt(0).max(1e9),
    warehouseId: z.string().uuid(),
    dueDate: z.string().regex(ISO_DATE).nullable().optional(),
  })).min(1).max(100),
});

type PlanItem = {
  id: string;
  sku: string;
  name: string;
  uom: string | null;
  reorderLevel: number;
  reorderQty: number;
  leadTimeDays: number;
  defaultWarehouseId: string | null;
  available: number;
  onOrder: number;
  inProduction: number;
};
type PlanBom = { id: string; itemId: string; outputQty: number; leadDays: number; components: { itemId: string; perUnit: number }[] };

const PURCHASE_OPEN = `('approved','sent','confirmed','partially_received')`;

/** Material requirements planning over default BOMs plus the manufacturing dashboard. */
export class PlanningService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly production: ProductionService,
  ) {}

  /**
   * Nets open production demand, confirmed sales orders and reorder levels against stock,
   * open purchase orders and open production, level by level (low-level codes), so a
   * sub-assembly's planned production adds demand to its own components before those are netted.
   * Sales lines count only what is neither shipped nor already reserved, because reserved
   * stock is already out of `available`.
   */
  async plan(actor: Actor, workspaceId: string, query: z.infer<typeof planningQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.planning);
      const items = await this.loadItems(tx, workspaceId);
      const boms = await this.loadBoms(tx, workspaceId);
      const demand = new Map<string, number>();
      const rows = await tx.query<{ itemId: string; qty: number }>(
        `SELECT m.item_id AS "itemId", sum(greatest(m.required_qty - m.issued_qty, 0))::float AS qty
           FROM mfg_order_materials m JOIN mfg_production_orders o ON o.id = m.order_id
          WHERE o.workspace_id = $1 AND o.status IN ('draft','released','in_progress')
          GROUP BY m.item_id`,
        [workspaceId],
      );
      for (const r of rows) demand.set(r.itemId, r.qty);
      const dependent = new Map(demand);
      const salesRows = await tx.query<{ itemId: string; qty: number; needBy: string | null; orders: number }>(
        `SELECT l.item_id AS "itemId", sum(x.open)::float AS qty, min(o.requested_date)::text AS "needBy", count(DISTINCT o.id)::int AS orders
           FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
          CROSS JOIN LATERAL (SELECT greatest(${TARGET_SQL('l', 'o')} - l.delivered_qty - ${RESERVED_SQL('l')}, 0) AS open) x
          WHERE o.workspace_id = $1 AND o.status = 'confirmed' AND l.item_id IS NOT NULL AND ${STOCK_LINE_SQL('l')} AND x.open > 0
          GROUP BY l.item_id`,
        [workspaceId],
      );
      const sales = new Map(salesRows.map((r) => [r.itemId, r]));
      for (const r of salesRows) demand.set(r.itemId, (demand.get(r.itemId) ?? 0) + r.qty);

      const levels = lowLevelCodes(boms);
      const order = [...items.values()].sort((a, b) => (levels.get(a.id) ?? 0) - (levels.get(b.id) ?? 0));
      const model = await CostModel.load(tx, workspaceId, scope.settings.valuationMethod);
      const today = todayIso();
      const make: Record<string, unknown>[] = [];
      const buy: Record<string, unknown>[] = [];
      const components = new Set(boms.flatMap((b) => b.components.map((c) => c.itemId)));

      for (const item of order) {
        const bom = boms.find((b) => b.itemId === item.id);
        const need = demand.get(item.id) ?? 0;
        const supply = item.available + item.onOrder + item.inProduction;
        const projected = supply - need;
        const target = item.reorderLevel;
        let suggested = 0;
        if (projected < target || (projected <= 0 && need > 0)) {
          suggested = Math.max(item.reorderQty, target - projected);
          if (bom) suggested = Math.ceil(suggested / bom.outputQty) * bom.outputQty;
          suggested = qty(suggested);
        }
        const base = {
          itemId: item.id, sku: item.sku, name: item.name, uom: item.uom, level: levels.get(item.id) ?? 0,
          available: qty(item.available), onOrder: qty(item.onOrder), inProduction: qty(item.inProduction),
          demand: qty(need), dependentDemand: qty(dependent.get(item.id) ?? 0), projected: qty(projected),
          salesDemand: qty(sales.get(item.id)?.qty ?? 0), salesOrders: sales.get(item.id)?.orders ?? 0, salesNeedBy: sales.get(item.id)?.needBy ?? null,
          reorderLevel: item.reorderLevel, suggestedQty: suggested, unitCost: model.unitCost(item.id),
          warehouseId: item.defaultWarehouseId,
        };
        if (bom) {
          if (suggested > 0) {
            for (const c of bom.components) demand.set(c.itemId, (demand.get(c.itemId) ?? 0) + c.perUnit * suggested);
          }
          if (suggested > 0 || query.includeAll === 'true') {
            make.push({ ...base, bomId: bom.id, dueDate: earliest(addDaysIso(today, Math.max(1, bom.leadDays)), base.salesNeedBy, today), value: money(suggested * base.unitCost) });
          }
        } else if ((components.has(item.id) || sales.has(item.id)) && (suggested > 0 || (query.includeAll === 'true' && need > 0))) {
          buy.push({ ...base, leadTimeDays: item.leadTimeDays, needBy: earliest(addDaysIso(today, item.leadTimeDays), base.salesNeedBy, today), value: money(suggested * base.unitCost) });
        }
      }
      const warehouses = await tx.query<{ id: string }>(
        `SELECT id FROM scm_warehouses WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY is_default DESC, name LIMIT 1`,
        [workspaceId],
      );
      const fallback = warehouses[0]?.id ?? null;
      return {
        currency: scope.settings.baseCurrency,
        generatedAt: new Date().toISOString(),
        defaultWarehouseId: fallback,
        make: make.map((m) => ({ ...m, warehouseId: m.warehouseId ?? fallback })),
        buy,
        totals: {
          makeCount: make.filter((m) => Number(m.suggestedQty) > 0).length,
          buyCount: buy.filter((b) => Number(b.suggestedQty) > 0).length,
          makeValue: money(make.reduce((s, m) => s + Number(m.value ?? 0), 0)),
          buyValue: money(buy.reduce((s, b) => s + Number(b.value ?? 0), 0)),
        },
      };
    });
  }

  private async loadItems(tx: SqlExecutor, workspaceId: string): Promise<Map<string, PlanItem>> {
    const rows = await tx.query<PlanItem>(
      `SELECT i.id, i.sku, i.name, u.code AS uom, i.reorder_level::float AS "reorderLevel", i.reorder_qty::float AS "reorderQty",
              coalesce(i.lead_time_days, 0)::int AS "leadTimeDays", i.default_warehouse_id AS "defaultWarehouseId",
              coalesce(st.available, 0)::float AS available, coalesce(po.open, 0)::float AS "onOrder", coalesce(mo.open, 0)::float AS "inProduction"
         FROM scm_items i
         LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
         LEFT JOIN (SELECT item_id, sum(on_hand - reserved) AS available FROM scm_stock_balances GROUP BY item_id) st ON st.item_id = i.id
         LEFT JOIN (
           SELECT l.item_id, sum(greatest(l.quantity - l.received_qty, 0) * coalesce(nullif(l.conversion_factor, 0), 1)) AS open
             FROM scm_po_lines l JOIN scm_purchase_orders p ON p.id = l.po_id
            WHERE p.workspace_id = $1 AND p.status IN ${PURCHASE_OPEN} AND l.item_id IS NOT NULL AND p.drop_ship_order_id IS NULL
            GROUP BY l.item_id
         ) po ON po.item_id = i.id
         LEFT JOIN (
           SELECT item_id, sum(greatest(quantity - produced_qty - scrapped_qty, 0)) AS open
             FROM mfg_production_orders WHERE workspace_id = $1 AND status IN ('draft','released','in_progress') GROUP BY item_id
         ) mo ON mo.item_id = i.id
        WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type <> 'service'`,
      [workspaceId],
    );
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async loadBoms(tx: SqlExecutor, workspaceId: string): Promise<PlanBom[]> {
    const heads = await tx.query<{ id: string; itemId: string; outputQty: number; leadDays: number }>(
      `SELECT b.id, b.item_id AS "itemId", b.output_qty::float AS "outputQty",
              ceil(coalesce((SELECT sum(o.setup_minutes + o.run_minutes * b.output_qty) / 60 / 8 FROM mfg_bom_operations o WHERE o.bom_id = b.id), 0))::int AS "leadDays"
         FROM mfg_boms b WHERE b.workspace_id = $1 AND b.is_default`,
      [workspaceId],
    );
    const comps = await tx.query<{ bomId: string; itemId: string; perUnit: number }>(
      `SELECT c.bom_id AS "bomId", c.item_id AS "itemId", (c.quantity * (1 + c.scrap_pct / 100) / b.output_qty)::float AS "perUnit"
         FROM mfg_bom_components c JOIN mfg_boms b ON b.id = c.bom_id WHERE b.workspace_id = $1 AND b.is_default`,
      [workspaceId],
    );
    return heads.map((h) => ({ ...h, components: comps.filter((c) => c.bomId === h.id) }));
  }

  async createPlannedOrders(actor: Actor, workspaceId: string, body: z.infer<typeof planOrdersBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.planning);
      const ids: string[] = [];
      for (const [i, line] of body.lines.entries()) {
        try {
          ids.push(await this.production.insertOrder(tx, scope, {
            itemId: line.itemId, quantity: line.quantity, warehouseId: line.warehouseId, dueDate: line.dueDate ?? null,
            priority: 'normal', release: body.release, bomId: null, plannedStart: null, notes: 'Created from material planning',
          }, 'planning'));
        } catch (error) {
          if (error instanceof ValidationError) throw new ValidationError({ [`lines.${i}`]: error.details });
          throw error;
        }
      }
      return { created: ids.length, ids };
    });
  }

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.dashboard);
      const [kpi] = await tx.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE status = 'draft')::int AS draft,
                count(*) FILTER (WHERE status = 'released')::int AS released,
                count(*) FILTER (WHERE status = 'in_progress')::int AS "inProgress",
                count(*) FILTER (WHERE status IN ('draft','released','in_progress') AND due_date < current_date)::int AS late,
                count(*) FILTER (WHERE status = 'completed' AND completed_at >= now() - interval '30 days')::int AS "completed30",
                coalesce(sum(material_cost + operation_cost - output_value) FILTER (WHERE status IN ('released','in_progress')), 0)::float AS wip,
                coalesce(sum(material_cost + operation_cost - output_value) FILTER (WHERE status = 'completed' AND completed_at >= now() - interval '30 days'), 0)::float AS "variance30",
                (SELECT count(*) FROM mfg_boms WHERE workspace_id = $1 AND status = 'active')::int AS "activeBoms",
                (SELECT count(*) FROM mfg_work_centers WHERE workspace_id = $1 AND is_active)::int AS "workCenters"
           FROM mfg_production_orders WHERE workspace_id = $1`,
        [workspaceId],
      );
      const [shortages] = await tx.query<{ lines: number; orders: number }>(
        `SELECT count(*)::int AS lines, count(DISTINCT o.id)::int AS orders
           FROM mfg_order_materials m JOIN mfg_production_orders o ON o.id = m.order_id
          WHERE o.workspace_id = $1 AND o.status IN ('draft','released','in_progress') AND m.required_qty > m.issued_qty
            AND m.required_qty - m.issued_qty > coalesce((SELECT sum(s.on_hand - s.reserved) FROM scm_stock_balances s
                                                          WHERE s.item_id = m.item_id AND s.warehouse_id = o.warehouse_id), 0)`,
        [workspaceId],
      );
      const since = addDaysIso(todayIso(), -13);
      const trend = await tx.query<{ day: string; quantity: number; value: number }>(
        `SELECT d::date::text AS day, coalesce(sum(l.quantity), 0)::float AS quantity, coalesce(sum(l.total_value), 0)::float AS value
           FROM generate_series($2::date, current_date, interval '1 day') d
           LEFT JOIN scm_stock_ledger l ON l.workspace_id = $1 AND l.source_type = $3 AND l.movement_type = 'receipt'
                                       AND l.quantity > 0 AND l.source_line_id IS NULL AND l.occurred_at::date = d::date
          GROUP BY d ORDER BY d`,
        [workspaceId, since, ORDER_SOURCE],
      );
      const load = await tx.query(
        `SELECT w.id, w.code, w.name, w.kind,
                round(w.hours_per_day * 60 * w.efficiency_pct / 100)::float AS "capacityPerDay",
                coalesce(sum(greatest(op.planned_minutes - op.actual_minutes, 0)) FILTER (WHERE po.id IS NOT NULL), 0)::float AS "openMinutes",
                count(op.id) FILTER (WHERE po.id IS NOT NULL)::int AS operations
           FROM mfg_work_centers w
           LEFT JOIN mfg_order_operations op ON op.work_center_id = w.id AND op.status <> 'done'
           LEFT JOIN mfg_production_orders po ON po.id = op.order_id AND po.status IN ('released','in_progress')
          WHERE w.workspace_id = $1 AND w.is_active
          GROUP BY w.id ORDER BY "openMinutes" DESC, w.code LIMIT 12`,
        [workspaceId],
      );
      const upcoming = await tx.query(
        `SELECT o.id, o.number, i.sku AS "itemSku", i.name AS "itemName", o.quantity::float AS quantity, o.produced_qty::float AS "producedQty",
                o.status, o.priority, o.due_date::text AS "dueDate", (o.due_date < current_date) AS late
           FROM mfg_production_orders o JOIN scm_items i ON i.id = o.item_id
          WHERE o.workspace_id = $1 AND o.status IN ('draft','released','in_progress')
          ORDER BY o.due_date NULLS LAST, o.created_at LIMIT 8`,
        [workspaceId],
      );
      const output30 = trend.reduce((s, d) => s + d.value, 0);
      return {
        currency: scope.settings.baseCurrency,
        kpis: { ...kpi, shortageLines: shortages?.lines ?? 0, shortageOrders: shortages?.orders ?? 0, output14: money(output30) },
        trend,
        load,
        upcoming,
      };
    });
  }
}

/** The customer's wanted-by date when it is sooner than lead time allows, but never in the past. */
function earliest(leadDate: string, wantedBy: string | null, today: string): string {
  if (!wantedBy || wantedBy >= leadDate) return leadDate;
  return wantedBy < today ? today : wantedBy;
}

/** Low-level code per item: the deepest BOM level it appears at (0 = never a component). Cycles are cut. */
function lowLevelCodes(boms: PlanBom[]): Map<string, number> {
  const codes = new Map<string, number>();
  for (let pass = 0; pass < 20; pass++) {
    let changed = false;
    for (const bom of boms) {
      const parent = codes.get(bom.itemId) ?? 0;
      for (const c of bom.components) {
        if ((codes.get(c.itemId) ?? 0) < parent + 1) {
          codes.set(c.itemId, parent + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return codes;
}
