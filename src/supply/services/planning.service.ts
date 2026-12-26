import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { addDaysIso, audit, contains, json, money, nextNumber, num, pageFrom, paged, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';
import {
  classifyAbc,
  classifyXyz,
  type ForecastMethod,
  forecastDemand,
  mean,
  type PlanAction,
  planItem,
  type PlanningPolicy,
  stdev,
  stockPolicy,
} from '../planning/math.js';
import type { ProcurementService } from './procurement.service.js';
import { bestOffer, priceOffers } from './sourcing.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();

/** Ledger movements that represent real consumption (transfers and returns only move stock around). */
const DEMAND_MOVEMENTS = ['issue', 'consumption', 'maintenance_issue'] as const;
const OPEN_PO = ['draft', 'pending_approval', 'approved', 'sent', 'confirmed', 'partially_received'];
const OPEN_REQ = ['draft', 'pending_approval', 'approved', 'sourcing', 'partially_ordered'];
type PlanScope = {
  organizationId: string;
  workspaceId: string;
  userId: string | null;
  auditActor: SupplyScope['auditActor'];
  settings: Pick<SupplyScope['settings'], 'prefixes' | 'baseCurrency'>;
};

const ACTION_RANK: Record<PlanAction, number> = { order: 0, expedite: 1, excess: 2, ok: 3, no_demand: 4 };

export const profileBody = z.object({
  profiles: z
    .array(
      z.object({
        itemId: uuid,
        policy: z.enum(['rop', 'min_max', 'periodic', 'lot_for_lot']).default('rop'),
        forecastMethod: z.enum(['auto', 'sma', 'ses', 'holt', 'croston']).default('auto'),
        serviceLevel: z.coerce.number().min(0.5).max(0.999).default(0.95),
        reviewPeriodDays: z.number().int().min(1).max(365).default(7),
        leadTimeDays: z.number().int().min(0).max(730).nullable().optional(),
        orderCost: z.coerce.number().min(0).max(1e9).default(0),
        holdingCostPct: z.coerce.number().min(0).max(500).default(20),
        minOrderQty: z.coerce.number().min(0).max(1e9).default(0),
        orderMultiple: z.coerce.number().min(0).max(1e9).default(0),
        isExcluded: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(2000),
});

export const runBody = z.object({
  historyWeeks: z.number().int().min(8).max(104).default(26),
  horizonWeeks: z.number().int().min(4).max(52).default(12),
  abcA: z.number().min(0.5).max(0.95).default(0.8),
  abcB: z.number().min(0.6).max(0.99).default(0.95),
  itemIds: z.array(uuid).max(20_000).optional(),
});

export const resultQuery = z.object({
  action: z.string().trim().max(40).optional(),
  abc: z.enum(['A', 'B', 'C']).optional(),
  xyz: z.enum(['X', 'Y', 'Z']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const applyBody = z.object({ itemIds: z.array(uuid).min(1).max(5000) });
export const releasePlanBody = z.object({ itemIds: z.array(uuid).min(1).max(500), submit: z.boolean().default(false) });

type ItemRow = {
  id: string; sku: string; name: string; decimals: number; leadTimeDays: number | null; preferredVendorId: string | null; unitCost: number;
  reorderLevel: number; reorderQty: number; warehouseId: string | null;
  policy: PlanningPolicy | null; forecastMethod: ForecastMethod | 'auto' | null; serviceLevel: number | null; reviewPeriodDays: number | null;
  profileLeadTime: number | null; orderCost: number | null; holdingCostPct: number | null; minOrderQty: number | null; orderMultiple: number | null;
};

type ResultRow = {
  itemId: string; method: string; history: number[]; forecast: number[]; avgDailyDemand: number; demandStdDaily: number;
  errorPct: number | null; biasPct: number | null; annualQty: number; annualValue: number; abc: 'A' | 'B' | 'C'; xyz: 'X' | 'Y' | 'Z';
  cv: number | null; unitCost: number; leadTimeDays: number; serviceLevel: number; safetyStock: number; reorderPoint: number; eoq: number;
  min: number; max: number; onHand: number; available: number; onOrder: number; requested: number; coverageDays: number | null;
  stockoutOn: string | null; plannedQty: number; orderBy: string | null; action: PlanAction; vendorId: string | null; unitPrice: number | null;
  priceSource: string | null; currentReorderLevel: number; currentReorderQty: number;
};

const RESULT_COLUMNS = `r.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, r.method, r.history, r.forecast,
  r.avg_daily_demand::float AS "avgDailyDemand", r.demand_std_daily::float AS "demandStdDaily", r.forecast_error_pct::float AS "forecastErrorPct",
  r.bias_pct::float AS "biasPct", r.annual_qty::float AS "annualQty", r.annual_value::float AS "annualValue", r.abc_class AS "abcClass",
  r.xyz_class AS "xyzClass", r.cv::float AS cv, r.unit_cost::float AS "unitCost", r.lead_time_days AS "leadTimeDays", r.service_level::float AS "serviceLevel",
  r.safety_stock::float AS "safetyStock", r.reorder_point::float AS "reorderPoint", r.eoq::float AS eoq, r.suggested_min::float AS "suggestedMin",
  r.suggested_max::float AS "suggestedMax", r.on_hand::float AS "onHand", r.available::float AS available, r.on_order::float AS "onOrder",
  r.requested::float AS requested, r.coverage_days::float AS "coverageDays", r.stockout_on::text AS "stockoutOn", r.planned_qty::float AS "plannedQty",
  r.order_by::text AS "orderBy", r.action, r.vendor_id AS "vendorId", v.name AS "vendorName", r.unit_price::float AS "unitPrice", r.price_source AS "priceSource",
  r.current_reorder_level::float AS "currentReorderLevel", r.current_reorder_qty::float AS "currentReorderQty", r.applied_at AS "appliedAt",
  r.requisition_id AS "requisitionId", rq.number AS "requisitionNumber"`;

const RESULT_JOINS = `JOIN scm_items i ON i.id = r.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
  LEFT JOIN scm_vendors v ON v.id = r.vendor_id LEFT JOIN scm_requisitions rq ON rq.id = r.requisition_id`;

/**
 * Demand planning and replenishment (MRP-style net requirements):
 * forecasts weekly consumption from the stock ledger, classifies items ABC/XYZ, derives safety
 * stock / reorder point / EOQ per item policy, nets against stock, open POs and replenishment
 * requisitions, and proposes planned orders sourced from agreements and price lists.
 * A run is computed in memory from five set-based reads and written with one bulk insert.
 */
export class PlanningService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly procurement: ProcurementService,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.replenishment) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  private readAny(scope: SupplyScope) {
    this.ctx.access.requireAny(scope, [S.forecast, S.replenishment, S.inventoryAnalysis]);
  }

  // --- Profiles --------------------------------------------------------------------------
  async profiles(actor: Actor, workspaceId: string, query: { q?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.readAny(scope);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = [`i.workspace_id = $1`, `i.deleted_at IS NULL`, `i.is_active`, `i.item_type <> 'service'`];
      if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT i.id AS "itemId", i.sku, i.name AS "itemName", i.lead_time_days AS "itemLeadTimeDays", (pp.item_id IS NOT NULL) AS customised,
                coalesce(pp.policy, 'rop') AS policy, coalesce(pp.forecast_method, 'auto') AS "forecastMethod",
                coalesce(pp.service_level, 0.95)::float AS "serviceLevel", coalesce(pp.review_period_days, 7) AS "reviewPeriodDays",
                pp.lead_time_days AS "leadTimeDays", coalesce(pp.order_cost, 0)::float AS "orderCost", coalesce(pp.holding_cost_pct, 20)::float AS "holdingCostPct",
                coalesce(pp.min_order_qty, 0)::float AS "minOrderQty", coalesce(pp.order_multiple, 0)::float AS "orderMultiple",
                coalesce(pp.is_excluded, false) AS "isExcluded", count(*) OVER()::int AS "totalCount"
           FROM scm_items i LEFT JOIN scm_planning_profiles pp ON pp.item_id = i.id
          WHERE ${where.join(' AND ')} ORDER BY i.sku LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async saveProfiles(actor: Actor, workspaceId: string, input: z.infer<typeof profileBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.replenishment, AccessLevel.UPDATE);
      const ids = input.profiles.map((p) => p.itemId);
      if (new Set(ids).size !== ids.length) throw new ValidationError({ profiles: 'Each item can appear once' });
      const known = await tx.query<{ id: string }>(`SELECT id FROM scm_items WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND deleted_at IS NULL`, [ids, workspaceId]);
      if (known.length !== ids.length) throw new ValidationError({ profiles: 'One or more items are unknown in this workspace' });
      await bulkInsert(
        tx,
        'scm_planning_profiles',
        ['item_id', 'workspace_id', 'policy', 'forecast_method', 'service_level', 'review_period_days', 'lead_time_days', 'order_cost', 'holding_cost_pct',
          'min_order_qty', 'order_multiple', 'is_excluded', 'updated_by'],
        input.profiles.map((p) => [p.itemId, workspaceId, p.policy, p.forecastMethod, p.serviceLevel, p.reviewPeriodDays, p.leadTimeDays ?? null, p.orderCost,
          p.holdingCostPct, p.minOrderQty, p.orderMultiple, p.isExcluded, scope.userId]),
        `ON CONFLICT (item_id) DO UPDATE SET policy = EXCLUDED.policy, forecast_method = EXCLUDED.forecast_method, service_level = EXCLUDED.service_level,
           review_period_days = EXCLUDED.review_period_days, lead_time_days = EXCLUDED.lead_time_days, order_cost = EXCLUDED.order_cost,
           holding_cost_pct = EXCLUDED.holding_cost_pct, min_order_qty = EXCLUDED.min_order_qty, order_multiple = EXCLUDED.order_multiple,
           is_excluded = EXCLUDED.is_excluded, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      );
      await auditOf(tx, scope, 'planning_profile', null, 'saved', { items: ids.length });
      return { saved: ids.length };
    });
  }

  // --- Runs ------------------------------------------------------------------------------
  async run(actor: Actor, workspaceId: string, input: z.infer<typeof runBody>) {
    if (input.abcB <= input.abcA) throw new ValidationError({ abcB: 'The B threshold must be above the A threshold' });
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.replenishment, AccessLevel.WRITE);
      return this.runTx(tx, scope, input, 'manual');
    });
  }

  /**
   * The partial unique index on running runs serialises concurrent runs per workspace: a second
   * transaction waits on the first and only proceeds once it has committed as completed.
   */
  async runTx(tx: SqlExecutor, scope: PlanScope, input: z.infer<typeof runBody>, trigger: 'manual' | 'scheduled') {
    const workspaceId = scope.workspaceId;
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'planning_run', scope.settings.prefixes);
    await tx.query(
      `INSERT INTO scm_planning_runs (id, organization_id, workspace_id, number, status, trigger, history_weeks, horizon_weeks, params, created_by)
       VALUES ($1,$2,$3,$4,'running',$5,$6,$7,$8,$9)`,
      [id, scope.organizationId, workspaceId, number, trigger, input.historyWeeks, input.horizonWeeks, json(input), scope.userId],
    );
    const today = todayIso();
    const items = await this.loadItems(tx, workspaceId, input.itemIds ?? null);
    const itemIds = items.map((i) => i.id);
    const [history, positions, supply, offers] = await Promise.all([
      this.weeklyDemand(tx, workspaceId, itemIds, input.historyWeeks),
      this.positions(tx, workspaceId, itemIds),
      this.openSupply(tx, workspaceId, itemIds),
      priceOffers(tx, workspaceId, itemIds, today),
    ]);

    const rows: ResultRow[] = items.map((item) => {
      const series = history.get(item.id) ?? Array<number>(input.historyWeeks).fill(0);
      const fc = forecastDemand(series, input.horizonWeeks, item.forecastMethod ?? 'auto');
      const weeklyForecast = fc.forecast.length ? mean(fc.forecast.slice(0, Math.min(4, fc.forecast.length))) : 0;
      const dailyDemand = weeklyForecast / 7;
      const weeklyStd = stdev(series);
      const cvBase = mean(series);
      const cv = cvBase > 0 ? weeklyStd / cvBase : null;
      const leadTimeDays = item.profileLeadTime ?? item.leadTimeDays ?? 14;
      const pos = positions.get(item.id) ?? { onHand: 0, available: 0 };
      const open = supply.get(item.id) ?? { onOrder: 0, requested: 0 };
      const roughQty = Math.max(dailyDemand * Math.max(item.reviewPeriodDays ?? 7, 1), 1);
      const offer = bestOffer(offers.get(item.id) ?? [], roughQty, scope.settings.baseCurrency);
      const unitCost = item.unitCost || offer?.netPrice || 0;
      const policyInput = {
        dailyDemand, dailyStd: weeklyStd / Math.sqrt(7), leadTimeDays, reviewDays: item.reviewPeriodDays ?? 7, serviceLevel: item.serviceLevel ?? 0.95,
        unitCost, orderCost: item.orderCost ?? 0, holdingPct: item.holdingCostPct ?? 20, minOrderQty: item.minOrderQty ?? 0,
        orderMultiple: item.orderMultiple ?? 0, decimals: item.decimals, policy: item.policy ?? 'rop',
      } as const;
      const policy = stockPolicy(policyInput);
      const plan = planItem({
        policy, dailyDemand, leadTimeDays, available: pos.available, onOrder: open.onOrder, requested: open.requested,
        minOrderQty: policyInput.minOrderQty, orderMultiple: policyInput.orderMultiple, decimals: item.decimals,
      });
      // Re-source at the planned quantity: a larger order may reach a better price break.
      const sourced = plan.plannedQty > 0 ? (bestOffer(offers.get(item.id) ?? [], plan.plannedQty, scope.settings.baseCurrency) ?? offer) : offer;
      const annualQty = dailyDemand * 365;
      return {
        itemId: item.id, method: fc.method, history: series, forecast: fc.forecast, avgDailyDemand: Number(dailyDemand.toFixed(6)),
        demandStdDaily: Number((weeklyStd / Math.sqrt(7)).toFixed(6)), errorPct: fc.errorPct, biasPct: fc.biasPct, annualQty: qty(annualQty),
        annualValue: money(annualQty * unitCost), abc: 'C', xyz: classifyXyz(cv), cv: cv === null ? null : Number(cv.toFixed(4)), unitCost: Number(unitCost.toFixed(4)),
        leadTimeDays, serviceLevel: policyInput.serviceLevel, safetyStock: policy.safetyStock, reorderPoint: policy.reorderPoint, eoq: policy.eoq,
        min: policy.min, max: policy.max, onHand: qty(pos.onHand), available: qty(pos.available), onOrder: qty(open.onOrder), requested: qty(open.requested),
        coverageDays: plan.coverageDays, stockoutOn: plan.stockoutInDays === null ? null : addDaysIso(today, Math.min(plan.stockoutInDays, 3650)),
        plannedQty: plan.plannedQty, orderBy: plan.orderInDays === null ? null : addDaysIso(today, Math.min(plan.orderInDays, 3650)), action: plan.action,
        vendorId: sourced?.vendorId ?? item.preferredVendorId, unitPrice: sourced ? Number(sourced.netPrice.toFixed(4)) : unitCost || null,
        priceSource: sourced ? `${sourced.source}:${sourced.sourceNumber}` : unitCost ? 'item_cost' : null,
        currentReorderLevel: item.reorderLevel, currentReorderQty: item.reorderQty,
      };
    });

    const classes = classifyAbc(rows.map((r) => ({ id: r.itemId, value: r.annualValue })), { a: input.abcA, b: input.abcB });
    for (const r of rows) r.abc = classes.get(r.itemId) ?? 'C';

    await bulkInsert(
      tx,
      'scm_planning_results',
      ['run_id', 'item_id', 'workspace_id', 'method', 'history', 'forecast', 'avg_daily_demand', 'demand_std_daily', 'forecast_error_pct', 'bias_pct',
        'annual_qty', 'annual_value', 'abc_class', 'xyz_class', 'cv', 'unit_cost', 'lead_time_days', 'service_level', 'safety_stock', 'reorder_point', 'eoq',
        'suggested_min', 'suggested_max', 'on_hand', 'available', 'on_order', 'requested', 'coverage_days', 'stockout_on', 'planned_qty', 'order_by', 'action',
        'vendor_id', 'unit_price', 'price_source', 'current_reorder_level', 'current_reorder_qty'],
      rows.map((r) => [id, r.itemId, workspaceId, r.method, json(r.history), json(r.forecast), r.avgDailyDemand, r.demandStdDaily, r.errorPct, r.biasPct,
        r.annualQty, r.annualValue, r.abc, r.xyz, r.cv, r.unitCost, r.leadTimeDays, r.serviceLevel, r.safetyStock, r.reorderPoint, r.eoq, r.min, r.max,
        r.onHand, r.available, r.onOrder, r.requested, r.coverageDays, r.stockoutOn, r.plannedQty, r.orderBy, r.action, r.vendorId, r.unitPrice,
        r.priceSource, r.currentReorderLevel, r.currentReorderQty]),
    );
    const summary = this.summarise(rows, today);
    await tx.query(
      `UPDATE scm_planning_runs SET status = 'completed', completed_at = now(), item_count = $2, summary = $3 WHERE id = $1`,
      [id, rows.length, json(summary)],
    );
    await audit(tx, {
      organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: 'planning_run', entityId: id, entityRef: number,
      action: 'completed', data: { items: rows.length, trigger },
    });
    return { id, number, itemCount: rows.length, summary };
  }

  private summarise(rows: readonly ResultRow[], today: string) {
    const count = <K extends string>(key: (r: ResultRow) => K) => rows.reduce<Record<string, number>>((m, r) => ((m[key(r)] = (m[key(r)] ?? 0) + 1), m), {});
    const ordering = rows.filter((r) => r.action === 'order');
    const atRisk = rows.filter((r) => r.stockoutOn !== null && r.avgDailyDemand > 0 && r.stockoutOn <= addDaysIso(today, r.leadTimeDays));
    const totalValue = rows.reduce((s, r) => s + r.annualValue, 0);
    const errors = rows.filter((r) => r.errorPct !== null).map((r) => r.errorPct!);
    return {
      actions: count((r) => r.action),
      abc: count((r) => r.abc),
      xyz: count((r) => r.xyz),
      matrix: count((r) => `${r.abc}${r.xyz}`),
      methods: count((r) => r.method),
      plannedOrderLines: ordering.length,
      plannedOrderValue: money(ordering.reduce((s, r) => s + r.plannedQty * (r.unitPrice ?? r.unitCost), 0)),
      atRisk: atRisk.length,
      excessValue: money(rows.filter((r) => r.action === 'excess').reduce((s, r) => s + Math.max(r.available - r.max, 0) * r.unitCost, 0)),
      annualConsumptionValue: money(totalValue),
      avgForecastErrorPct: errors.length ? Math.round(mean(errors) * 10) / 10 : null,
    };
  }

  private async loadItems(tx: SqlExecutor, workspaceId: string, only: readonly string[] | null): Promise<ItemRow[]> {
    return tx.query<ItemRow>(
      `SELECT i.id, i.sku, i.name, coalesce(u.decimals, 0) AS decimals, i.lead_time_days AS "leadTimeDays", i.preferred_vendor_id AS "preferredVendorId",
              coalesce(nullif(i.average_cost, 0), nullif(i.last_purchase_price, 0), i.standard_cost, 0)::float AS "unitCost",
              greatest(i.reorder_level, i.min_stock)::float AS "reorderLevel", i.reorder_qty::float AS "reorderQty", i.default_warehouse_id AS "warehouseId",
              pp.policy, pp.forecast_method AS "forecastMethod", pp.service_level::float AS "serviceLevel", pp.review_period_days AS "reviewPeriodDays",
              pp.lead_time_days AS "profileLeadTime", pp.order_cost::float AS "orderCost", pp.holding_cost_pct::float AS "holdingCostPct",
              pp.min_order_qty::float AS "minOrderQty", pp.order_multiple::float AS "orderMultiple"
         FROM scm_items i JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_planning_profiles pp ON pp.item_id = i.id
        WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type <> 'service'
          AND coalesce(pp.is_excluded, false) = false AND ($2::uuid[] IS NULL OR i.id = ANY($2::uuid[]))
        ORDER BY i.id`,
      [workspaceId, only],
    );
  }

  /** Weekly consumption per item, oldest week first; week 0 is the 7 days ending now. One grouped range scan of the ledger. */
  private async weeklyDemand(tx: SqlExecutor, workspaceId: string, itemIds: readonly string[], weeks: number): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (itemIds.length === 0) return out;
    const rows = await tx.query<{ itemId: string; week: number; q: number }>(
      `SELECT item_id AS "itemId", floor(extract(epoch FROM (now() - occurred_at)) / 604800)::int AS week, -sum(quantity)::float AS q
         FROM scm_stock_ledger
        WHERE workspace_id = $1 AND item_id = ANY($2::uuid[]) AND bucket = 'on_hand' AND quantity < 0
          AND movement_type = ANY($3::text[]) AND occurred_at > now() - make_interval(days => $4 * 7)
        GROUP BY 1, 2`,
      [workspaceId, itemIds, DEMAND_MOVEMENTS, weeks],
    );
    for (const r of rows) {
      if (r.week < 0 || r.week >= weeks) continue;
      let series = out.get(r.itemId);
      if (!series) {
        series = Array<number>(weeks).fill(0);
        out.set(r.itemId, series);
      }
      series[weeks - 1 - r.week] = qty(num(r.q));
    }
    return out;
  }

  private async positions(tx: SqlExecutor, workspaceId: string, itemIds: readonly string[]) {
    const rows = await tx.query<{ itemId: string; onHand: number; available: number }>(
      `SELECT item_id AS "itemId", sum(on_hand)::float AS "onHand", sum(on_hand - reserved)::float AS available
         FROM scm_stock_balances WHERE workspace_id = $1 AND item_id = ANY($2::uuid[]) GROUP BY item_id`,
      [workspaceId, itemIds],
    );
    return new Map(rows.map((r) => [r.itemId, r]));
  }

  /** Supply already in the pipeline: open PO quantities and replenishment requisitions not yet on a PO. */
  private async openSupply(tx: SqlExecutor, workspaceId: string, itemIds: readonly string[]) {
    const out = new Map<string, { onOrder: number; requested: number }>();
    if (itemIds.length === 0) return out;
    const po = await tx.query<{ itemId: string; q: number }>(
      `SELECT pl.item_id AS "itemId", sum(greatest(pl.quantity - pl.received_qty, 0) * pl.conversion_factor)::float AS q
         FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
        WHERE p.workspace_id = $1 AND pl.item_id = ANY($2::uuid[]) AND p.deleted_at IS NULL AND p.status = ANY($3::text[])
          AND pl.status NOT IN ('cancelled','closed') AND p.drop_ship_order_id IS NULL
        GROUP BY 1`,
      [workspaceId, itemIds, OPEN_PO],
    );
    const req = await tx.query<{ itemId: string; q: number }>(
      `SELECT rl.item_id AS "itemId", sum(greatest(rl.quantity - rl.ordered_qty - rl.issued_qty, 0))::float AS q
         FROM scm_requisition_lines rl JOIN scm_requisitions r ON r.id = rl.requisition_id
        WHERE r.workspace_id = $1 AND rl.item_id = ANY($2::uuid[]) AND r.deleted_at IS NULL AND r.source = 'reorder'
          AND r.status = ANY($3::text[]) AND rl.status <> 'cancelled'
        GROUP BY 1`,
      [workspaceId, itemIds, OPEN_REQ],
    );
    for (const r of po) out.set(r.itemId, { onOrder: num(r.q), requested: 0 });
    for (const r of req) out.set(r.itemId, { onOrder: out.get(r.itemId)?.onOrder ?? 0, requested: num(r.q) });
    return out;
  }

  async runs(actor: Actor, workspaceId: string, query: { page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.readAny(scope);
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.status, r.trigger, r.history_weeks AS "historyWeeks", r.horizon_weeks AS "horizonWeeks", r.item_count AS "itemCount",
                r.summary, r.started_at AS "startedAt", r.completed_at AS "completedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
                count(*) OVER()::int AS "totalCount"
           FROM scm_planning_runs r LEFT JOIN core_users u ON u.id = r.created_by
          WHERE r.workspace_id = $1 ORDER BY r.started_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [workspaceId],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  private async latestRunId(tx: SqlExecutor, workspaceId: string): Promise<string | null> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM scm_planning_runs WHERE workspace_id = $1 AND status = 'completed' ORDER BY completed_at DESC LIMIT 1`,
      [workspaceId],
    );
    return rows[0]?.id ?? null;
  }

  /** Run header plus a filtered, urgency-ordered page of results. `latest` resolves to the newest completed run. */
  async results(actor: Actor, workspaceId: string, runId: string, query: z.infer<typeof resultQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.readAny(scope);
      const id = runId === 'latest' ? await this.latestRunId(tx, workspaceId) : runId;
      if (!id) return null;
      const head = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.status, r.trigger, r.history_weeks AS "historyWeeks", r.horizon_weeks AS "horizonWeeks", r.item_count AS "itemCount",
                r.params, r.summary, r.started_at AS "startedAt", r.completed_at AS "completedAt",
                (r.id = (SELECT x.id FROM scm_planning_runs x WHERE x.workspace_id = r.workspace_id AND x.status = 'completed' ORDER BY x.completed_at DESC LIMIT 1)) AS "isLatest"
           FROM scm_planning_runs r WHERE r.id = $1 AND r.workspace_id = $2`,
        [id, workspaceId],
      );
      if (!head[0]) throw new NotFoundError('Planning run', id);
      const page = pageFrom(query);
      const p = new Params([id]);
      const where = ['r.run_id = $1'];
      if (query.action) where.push(`r.action = ANY(${p.add(query.action.split(',').map((s) => s.trim()))}::text[])`);
      if (query.abc) where.push(`r.abc_class = ${p.add(query.abc)}`);
      if (query.xyz) where.push(`r.xyz_class = ${p.add(query.xyz)}`);
      if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE $${p.values.length})`);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${RESULT_COLUMNS}, count(*) OVER()::int AS "totalCount"
           FROM scm_planning_results r ${RESULT_JOINS}
          WHERE ${where.join(' AND ')}
          ORDER BY CASE r.action ${Object.entries(ACTION_RANK).map(([a, n]) => `WHEN '${a}' THEN ${n}`).join(' ')} END,
                   r.coverage_days NULLS LAST, r.annual_value DESC, i.sku
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const items = rows.map(({ totalCount: _t, ...r }) => (cost ? r : { ...r, unitCost: null, annualValue: null, unitPrice: null }));
      return { run: head[0], results: paged(items, Number(rows[0]?.totalCount ?? 0), page), canSeeCost: cost };
    });
  }

  /** ABC × XYZ matrix with counts and consumption value per cell for the inventory analysis page. */
  async analysis(actor: Actor, workspaceId: string, runId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.inventoryAnalysis);
      this.readAny(scope);
      const id = runId === 'latest' ? await this.latestRunId(tx, workspaceId) : runId;
      if (!id) return null;
      const cost = this.ctx.access.canSeeCost(scope);
      const cells = await tx.query<{ abc: string; xyz: string; items: number; value: number; onHandValue: number }>(
        `SELECT abc_class AS abc, xyz_class AS xyz, count(*)::int AS items, sum(annual_value)::float AS value, sum(on_hand * unit_cost)::float AS "onHandValue"
           FROM scm_planning_results WHERE run_id = $1 AND workspace_id = $2 GROUP BY 1, 2 ORDER BY 1, 2`,
        [id, workspaceId],
      );
      const pareto = await tx.query<{ itemId: string; sku: string; name: string; value: number; abc: string }>(
        `SELECT r.item_id AS "itemId", i.sku, i.name, r.annual_value::float AS value, r.abc_class AS abc
           FROM scm_planning_results r JOIN scm_items i ON i.id = r.item_id
          WHERE r.run_id = $1 AND r.annual_value > 0 ORDER BY r.annual_value DESC, i.sku LIMIT 500`,
        [id],
      );
      const total = pareto.reduce((s, r) => s + r.value, 0);
      let running = 0;
      const curve = pareto.map((r, index) => {
        running += r.value;
        return { rank: index + 1, sku: r.sku, name: r.name, abc: r.abc, sharePct: total ? Math.round((running / total) * 1000) / 10 : 0, value: cost ? r.value : null };
      });
      return {
        runId: id,
        cells: cells.map((c) => ({ ...c, value: cost ? money(c.value) : null, onHandValue: cost ? money(c.onHandValue) : null })),
        curve,
        canSeeCost: cost,
      };
    });
  }

  private async lockLatest(tx: SqlExecutor, workspaceId: string, runId: string) {
    const latest = await this.latestRunId(tx, workspaceId);
    if (!latest) throw new NotFoundError('Planning run', runId);
    if (latest !== runId) throw new ConflictError('PLAN_STALE', 'A newer planning run exists; act on the latest plan');
    const run = await tx.query<{ completedAt: string }>(`SELECT completed_at AS "completedAt" FROM scm_planning_runs WHERE id = $1 FOR UPDATE`, [runId]);
    if (!run[0]) throw new NotFoundError('Planning run', runId);
  }

  /** Writes the computed policy into the item master (reorder level, safety stock as min, max, EOQ as reorder quantity) in one statement. */
  async apply(actor: Actor, workspaceId: string, runId: string, input: z.infer<typeof applyBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.replenishment, AccessLevel.UPDATE);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE, 'Applying reorder levels changes the item master; you need item access');
      await this.lockLatest(tx, workspaceId, runId);
      const rows = await tx.query<{ itemId: string; rop: number; ss: number; max: number; eoq: number }>(
        `SELECT r.item_id AS "itemId", r.reorder_point::float AS rop, r.safety_stock::float AS ss, r.suggested_max::float AS max, r.eoq::float AS eoq
           FROM scm_planning_results r JOIN scm_items i ON i.id = r.item_id
          WHERE r.run_id = $1 AND r.item_id = ANY($2::uuid[]) AND r.action <> 'no_demand'
          ORDER BY i.id FOR UPDATE OF r, i`,
        [runId, input.itemIds],
      );
      if (rows.length === 0) throw new ValidationError({ itemIds: 'None of these items have demand to plan from' });
      await tx.query(
        `UPDATE scm_items i SET reorder_level = u.rop, min_stock = u.ss, max_stock = u.max, reorder_qty = u.eoq, updated_at = now()
           FROM unnest($1::uuid[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[]) AS u(id, rop, ss, max, eoq)
          WHERE i.id = u.id AND i.workspace_id = $6`,
        [rows.map((r) => r.itemId), rows.map((r) => r.rop), rows.map((r) => r.ss), rows.map((r) => r.max), rows.map((r) => r.eoq), workspaceId],
      );
      await tx.query(`UPDATE scm_planning_results SET applied_at = now() WHERE run_id = $1 AND item_id = ANY($2::uuid[])`, [runId, rows.map((r) => r.itemId)]);
      await auditOf(tx, scope, 'planning_run', runId, 'policy_applied', { items: rows.map((r) => ({ itemId: r.itemId, reorderLevel: r.rop, reorderQty: r.eoq })) });
      return { applied: rows.length, skipped: input.itemIds.length - rows.length };
    });
  }

  /**
   * Turns planned orders into replenishment requisitions, one per sourced vendor, at the
   * planned quantity and sourced price. Results are locked and stamped with their requisition
   * so the same plan line can never be released twice.
   */
  async release(actor: Actor, workspaceId: string, runId: string, input: z.infer<typeof releasePlanBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.replenishment, AccessLevel.WRITE);
      this.ctx.access.require(scope, S.requisitions, AccessLevel.WRITE, 'Releasing planned orders raises requisitions; you need requisition access');
      await this.lockLatest(tx, workspaceId, runId);
      const rows = await tx.query<{ itemId: string; sku: string; plannedQty: number; vendorId: string | null; unitPrice: number | null; orderBy: string | null; warehouseId: string | null; requisitionId: string | null }>(
        `SELECT r.item_id AS "itemId", i.sku, r.planned_qty::float AS "plannedQty", r.vendor_id AS "vendorId", r.unit_price::float AS "unitPrice",
                r.order_by::text AS "orderBy", i.default_warehouse_id AS "warehouseId", r.requisition_id AS "requisitionId"
           FROM scm_planning_results r JOIN scm_items i ON i.id = r.item_id
          WHERE r.run_id = $1 AND r.item_id = ANY($2::uuid[]) ORDER BY r.item_id FOR UPDATE OF r`,
        [runId, input.itemIds],
      );
      const released = rows.filter((r) => r.requisitionId);
      if (released.length) throw new ConflictError('PLAN_RELEASED', `${released.map((r) => r.sku).join(', ')} already released from this plan`);
      const orderable = rows.filter((r) => r.plannedQty > 0);
      if (orderable.length === 0) throw new ValidationError({ itemIds: 'None of these items has a planned order' });
      const groups = new Map<string, typeof orderable>();
      for (const r of orderable) {
        const key = r.vendorId ?? 'none';
        const list = groups.get(key);
        if (list) list.push(r);
        else groups.set(key, [r]);
      }
      const created: { id: string; number: string; vendorId: string | null; lines: number }[] = [];
      for (const [key, lines] of groups) {
        const vendorId = key === 'none' ? null : key;
        const result = await this.procurement.insertRequisitionTx(tx, scope, {
          title: `Planned replenishment: ${lines.length} item(s)`, kind: 'goods', fulfillment: 'procure', priority: 'normal', isEmergency: false, submit: false,
          deliveryWarehouseId: lines[0]!.warehouseId, preferredVendorId: vendorId,
          justification: 'Raised from the replenishment plan (inventory position at or below the reorder point).',
          lines: lines.map((l) => ({
            lineType: 'item' as const, itemId: l.itemId, quantity: l.plannedQty, preferredVendorId: vendorId, specifications: {},
            ...(l.unitPrice !== null ? { estimatedUnitPrice: l.unitPrice } : {}),
          })),
        }, 'reorder');
        if (input.submit) await this.procurement.submitTx(tx, scope, result.id);
        await tx.query(`UPDATE scm_planning_results SET requisition_id = $3 WHERE run_id = $1 AND item_id = ANY($2::uuid[])`, [runId, lines.map((l) => l.itemId), result.id]);
        created.push({ id: result.id, number: result.number, vendorId, lines: lines.length });
      }
      await auditOf(tx, scope, 'planning_run', runId, 'released', { requisitions: created.map((c) => c.id), items: orderable.length });
      return { requisitions: created, skipped: input.itemIds.length - orderable.length };
    });
  }

  /** Scheduled weekly re-plan for one workspace, run as the system. Skips quietly if a run is already in progress. */
  async scheduledRun(workspaceId: string): Promise<{ runId: string | null; items: number }> {
    return this.ctx.sql.run(async (tx) => {
      const ws = await tx.query<{ organizationId: string; prefixes: Record<string, string>; baseCurrency: string }>(
        `SELECT organization_id AS "organizationId", prefixes, base_currency AS "baseCurrency" FROM scm_settings WHERE workspace_id = $1`,
        [workspaceId],
      );
      const row = ws[0];
      if (!row) return { runId: null, items: 0 };
      const busy = await tx.query(`SELECT 1 AS x FROM scm_planning_runs WHERE workspace_id = $1 AND status = 'running'`, [workspaceId]);
      if (busy.length) return { runId: null, items: 0 };
      const result = await this.runTx(tx, {
        organizationId: row.organizationId, workspaceId, userId: null, auditActor: { type: 'system', id: null },
        settings: { prefixes: row.prefixes ?? {}, baseCurrency: row.baseCurrency },
      }, runBody.parse({}), 'scheduled');
      return { runId: result.id, items: result.itemCount };
    });
  }
}
