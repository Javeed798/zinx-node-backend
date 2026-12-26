import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { ScmCrossDockAllocationRecord } from '../../persistence/scm-cross-dock-allocation.record.js';
import { type CrossDockDemandType, ScmCrossDockSettingsRecord } from '../../persistence/scm-cross-dock-settings.record.js';
import { ScmWarehouseTaskRecord } from '../../persistence/scm-warehouse-task.record.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { AVAILABLE_SQL } from '../../sales/common.js';
import { RESERVED_SQL, STOCK_LINE_SQL } from '../../sales/services/orders.service.js';
import type { SalesStock } from '../../sales/stock.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { Params, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';
import { scopePostContext, type StockService } from './stock.service.js';
import type { WarehouseTaskService } from './warehouse-task.service.js';

const S = SUPPLY_SLUGS;
const SALES = 'sales.deliveries';
const LIVE = ['open', 'assigned', 'in_progress'] as const;
const uuid = z.string().uuid();
const DEMAND_TYPES = ['sales_order', 'requisition'] as const;
/** Requisition priorities on the sales order scale (0 normal .. 3 critical). */
const REQ_PRIORITY_SQL = `CASE WHEN r.is_emergency THEN 3 WHEN r.priority = 'urgent' THEN 2 WHEN r.priority = 'high' THEN 1 ELSE 0 END`;
const OPEN_REQUISITION_SQL = `r.status NOT IN ('draft','pending_approval','rejected','returned','cancelled','closed','fulfilled')
  AND rl.status NOT IN ('cancelled','fulfilled') AND r.deleted_at IS NULL`;
const PLANNED_SQL = (type: string, line: string) => `coalesce((SELECT sum(a.planned_qty) FROM scm_cross_dock_allocations a
  WHERE a.demand_type = '${type}' AND a.demand_line_id = ${line} AND a.status = 'planned'), 0)`;

export const crossDockWarehouseQuery = z.object({ warehouseId: uuid });
export const crossDockSettingsBody = z.object({
  isEnabled: z.boolean(),
  stagingLocationId: uuid.nullable(),
  demandTypes: z.array(z.enum(DEMAND_TYPES)).min(1).max(2),
  horizonDays: z.coerce.number().int().min(0).max(365),
  autoPlan: z.boolean(),
  takeOverPutaway: z.boolean(),
});
export const crossDockPlanBody = z.object({
  warehouseId: uuid,
  /** Plan only these demand lines (as listed by the opportunities). Everything that matches when omitted. */
  lines: z.array(z.object({ demandType: z.enum(DEMAND_TYPES), lineId: uuid })).min(1).max(500).optional(),
});
export const crossDockFlowQuery = z.object({
  warehouseId: uuid.optional(),
  status: z.enum(['live', 'done', 'cancelled', 'all']).default('live'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

type Settings = Pick<ScmCrossDockSettingsRecord, 'isEnabled' | 'stagingLocationId' | 'demandTypes' | 'horizonDays' | 'autoPlan' | 'takeOverPutaway'>;
const DEFAULTS: Settings = { isEnabled: false, stagingLocationId: null, demandTypes: ['sales_order', 'requisition'], horizonDays: 7, autoPlan: false, takeOverPutaway: true };

type Position = {
  itemId: string; sku: string; itemName: string; uom: string | null; locationId: string; code: string; batchId: string | null; batchNo: string | null;
  expiryDate: string | null; free: number; promised: number; openPutaway: number; available: number;
};
type Demand = {
  demandType: CrossDockDemandType; demandId: string; lineId: string; ref: string; party: string | null; itemId: string; priority: number;
  dueDate: string | null; open: number; createdAt: string;
};
type Match = Demand & { positionKey: string; locationId: string; batchId: string | null; quantity: number; coveredByShelf: number };

/**
 * Cross-docking: received stock goes from the bay straight to the outbound staging bin for demand that is already
 * waiting, skipping putaway and a second pick. Planning raises `cross_dock` warehouse tasks with ordered demand
 * allocations; nothing is reserved until the operator completes the move, and then only what actually arrived in the
 * staging bin, line by line in plan order. Lines that could be served from free shelf stock are not cross-docked.
 */
export class CrossDockService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly uow: OrmUnitOfWork,
    private readonly stock: StockService,
    private readonly sales: SalesStock,
    private readonly tasks: WarehouseTaskService,
  ) {
    tasks.useSettler('cross_dock', {
      complete: (tx, scope, task, moved, to) => this.settleTx(tx, scope, task, moved, to),
      cancel: (tx, scope, task, reason) => this.cancelTx(tx, task, reason),
    });
    tasks.useBeforeGenerate((tx, scope, warehouseId) => this.autoPlanTx(tx, scope, warehouseId));
  }

  private async scope(sql: SqlExecutor, actor: Actor, workspaceId: string, minimum: number = AccessLevel.READ) {
    const scope = await this.ctx.access.scope(sql, actor, workspaceId, S.crossDock, [SALES]);
    this.ctx.access.require(scope, S.crossDock, minimum, minimum > AccessLevel.READ ? 'You cannot plan cross-docks' : 'You cannot view cross-docking');
    return scope;
  }

  // --- settings ----------------------------------------------------------------------------

  settings(actor: Actor, workspaceId: string, q: z.infer<typeof crossDockWarehouseQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId);
      await this.warehouse(sql, workspaceId, q.warehouseId);
      const row = await em.findOne(ScmCrossDockSettingsRecord, { where: { warehouseId: q.warehouseId, workspaceId } });
      const s = this.pick(row);
      const [staging] = s.stagingLocationId
        ? await sql.query<{ code: string }>(`SELECT full_code AS code FROM scm_locations WHERE id = $1`, [s.stagingLocationId])
        : [];
      return { warehouseId: q.warehouseId, ...s, stagingCode: staging?.code ?? null, canManage: this.ctx.access.can(scope, S.crossDock, AccessLevel.UPDATE), updatedAt: row?.updatedAt ?? null };
    });
  }

  saveSettings(actor: Actor, workspaceId: string, warehouseId: string, body: z.infer<typeof crossDockSettingsBody>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      await this.warehouse(sql, workspaceId, warehouseId);
      if (body.isEnabled && !body.stagingLocationId) throw new ValidationError({ stagingLocationId: 'Choose the staging bin cross-docked stock goes to' });
      if (body.stagingLocationId) {
        const [bin] = await sql.query<{ warehouseId: string; kind: string; isPickable: boolean; isActive: boolean }>(
          `SELECT warehouse_id AS "warehouseId", kind, is_pickable AS "isPickable", is_active AS "isActive"
             FROM scm_locations WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [body.stagingLocationId, workspaceId],
        );
        if (!bin || bin.warehouseId !== warehouseId) throw new ValidationError({ stagingLocationId: 'Choose a bin in this warehouse' });
        if (!bin.isActive || !bin.isPickable || ['zone', 'aisle', 'rack', 'receiving', 'quarantine', 'dispatch'].includes(bin.kind)) {
          throw new ValidationError({ stagingLocationId: 'The staging bin must be an active, pickable bin that can hold stock (not a bay or quarantine)' });
        }
      }
      await em.upsert(ScmCrossDockSettingsRecord, {
        warehouseId, workspaceId, ...body, demandTypes: [...new Set(body.demandTypes)], updatedBy: scope.userId, updatedAt: new Date(),
      }, ['warehouseId']);
      await auditOf(sql, scope, 'cross_dock_settings', warehouseId, 'updated', body);
      return { warehouseId, ...body };
    });
  }

  // --- opportunities and planning --------------------------------------------------------------

  /** What could be cross-docked right now: bay stock, the waiting demand it matches, and the plan it would make. */
  opportunities(actor: Actor, workspaceId: string, q: z.infer<typeof crossDockWarehouseQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId);
      await this.warehouse(sql, workspaceId, q.warehouseId);
      const settings = this.pick(await em.findOne(ScmCrossDockSettingsRecord, { where: { warehouseId: q.warehouseId, workspaceId } }));
      const { positions, demand, matches } = await this.match(sql, workspaceId, q.warehouseId, settings, this.ctx.access.can(scope, SALES, AccessLevel.READ));
      const positionKeys = new Set(matches.map((m) => m.positionKey));
      return {
        settings,
        positions: positions.map((p) => ({ ...p, matched: qty(matches.filter((m) => m.positionKey === key(p)).reduce((s, m) => s + m.quantity, 0)) })),
        matches: matches.map(({ positionKey: _k, ...m }) => m),
        waiting: demand.length,
        summary: {
          bays: positions.length,
          baysMatched: positionKeys.size,
          units: qty(matches.reduce((s, m) => s + m.quantity, 0)),
          lines: matches.length,
          coveredByShelf: qty(demand.reduce((s, d) => s + (matches.find((m) => m.lineId === d.lineId)?.coveredByShelf ?? 0), 0)),
        },
        canPlan: settings.isEnabled && this.ctx.access.can(scope, S.crossDock, AccessLevel.UPDATE),
      };
    });
  }

  plan(actor: Actor, workspaceId: string, body: z.infer<typeof crossDockPlanBody>) {
    return this.uow.run(async (tx) => {
      const scope = await this.scope(tx.sql, actor, workspaceId, AccessLevel.UPDATE);
      await this.warehouse(tx.sql, workspaceId, body.warehouseId);
      const settings = this.pick(await tx.em.findOne(ScmCrossDockSettingsRecord, { where: { warehouseId: body.warehouseId, workspaceId } }));
      if (!settings.isEnabled || !settings.stagingLocationId) throw new ConflictError('XDOCK_DISABLED', 'Turn cross-docking on for this warehouse and choose a staging bin first');
      return this.planTx(tx, scope, body.warehouseId, settings, { lines: body.lines, includeSales: this.ctx.access.can(scope, SALES, AccessLevel.READ) });
    });
  }

  /** Scheduled/queue generation: plans everything that matches when the warehouse has auto-planning on. */
  private async autoPlanTx(tx: OrmTx, scope: SupplyScope, warehouseId: string) {
    const row = await tx.em.findOne(ScmCrossDockSettingsRecord, { where: { warehouseId, workspaceId: scope.workspaceId } });
    if (!row?.isEnabled || !row.autoPlan || !row.stagingLocationId) return;
    await this.planTx(tx, scope, warehouseId, this.pick(row), { includeSales: true });
  }

  private async planTx(
    tx: OrmTx, scope: SupplyScope, warehouseId: string, settings: Settings,
    opts: { lines?: { demandType: CrossDockDemandType; lineId: string }[]; includeSales: boolean },
  ) {
    const { em, sql } = tx;
    const workspaceId = scope.workspaceId;
    const staging = settings.stagingLocationId!;
    await sql.query(`SELECT pg_advisory_xact_lock(hashtext('scm_warehouse_tasks'), hashtext($1))`, [warehouseId]);
    const { positions, matches: all } = await this.match(sql, workspaceId, warehouseId, settings, opts.includeSales);
    const wanted = opts.lines ? new Set(opts.lines.map((l) => `${l.demandType}:${l.lineId}`)) : null;
    const matches = wanted ? all.filter((m) => wanted.has(`${m.demandType}:${m.lineId}`)) : all;
    const skipped: { ref: string; reason: string }[] = [];
    if (wanted) {
      for (const l of opts.lines!) {
        if (!matches.some((m) => m.demandType === l.demandType && m.lineId === l.lineId)) skipped.push({ ref: l.lineId, reason: 'No longer waiting, already planned, or no bay stock matches' });
      }
    }
    const created: { id: string; number: string; sku: string; quantity: number; from: string; lines: { ref: string; quantity: number }[]; merged: boolean }[] = [];

    for (const p of positions) {
      const group = matches.filter((m) => m.positionKey === key(p));
      if (!group.length) continue;
      const total = qty(group.reduce((s, m) => s + m.quantity, 0));
      // Take over unclaimed putaway tasks for this stock when the free remainder is not enough.
      if (settings.takeOverPutaway && total > qty(p.free - p.promised) && p.openPutaway > 0) {
        const putaways = await em.find(ScmWarehouseTaskRecord, {
          where: { workspaceId, warehouseId, kind: 'putaway', status: 'open', itemId: p.itemId, fromLocationId: p.locationId, batchId: p.batchId ?? IsNull() },
          lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
        });
        for (const t of putaways.filter((x) => !x.assignedTo && (x.batchId ?? null) === p.batchId)) {
          await em.update(ScmWarehouseTaskRecord, { id: t.id }, { status: 'cancelled', cancelledAt: new Date(), cancelReason: `Cross-docked instead of put away`, updatedAt: new Date() });
          await auditOf(sql, scope, 'warehouse_task', t.id, 'cancelled', { reason: 'cross_dock_takeover' }, t.number);
        }
      }
      const priority = group.some((m) => m.dueDate !== null && m.dueDate <= today()) || group.some((m) => m.priority >= 2) ? 1 : 2;
      const refs = [...new Set(group.map((m) => m.ref))];
      const existing = await em.findOne(ScmWarehouseTaskRecord, {
        where: { workspaceId, kind: 'cross_dock', status: In([...LIVE]), itemId: p.itemId, fromLocationId: p.locationId, toLocationId: staging, batchId: p.batchId ?? IsNull() },
        lock: { mode: 'pessimistic_write' },
      });
      let task: { id: string; number: string };
      let seq = 0;
      if (existing && (existing.batchId ?? null) === p.batchId) {
        if (existing.status !== 'open' || existing.assignedTo) {
          for (const m of group) skipped.push({ ref: m.ref, reason: `${existing.number} for this stock is already being worked; plan again once it is done` });
          continue;
        }
        seq = await em.count(ScmCrossDockAllocationRecord, { where: { taskId: existing.id } });
        await em.update(ScmWarehouseTaskRecord, { id: existing.id }, {
          quantity: qty(existing.quantity + total), priority: Math.min(existing.priority, priority),
          sourceRef: truncate([existing.sourceRef, ...refs].filter(Boolean).join(', ')), updatedAt: new Date(),
        });
        task = { id: existing.id, number: existing.number };
      } else {
        task = await this.tasks.createTaskTx(tx, scope, warehouseId, {
          kind: 'cross_dock', priority, itemId: p.itemId, batchId: p.batchId, fromLocationId: p.locationId, toLocationId: staging,
          quantity: total, sourceType: 'cross_dock', sourceId: null, sourceRef: truncate(refs.join(', ')),
          notes: `Cross-dock for ${refs.length} waiting line(s)`,
        });
      }
      await em.insert(ScmCrossDockAllocationRecord, group.map((m, i) => ({
        id: randomUUID(), workspaceId, taskId: task.id, seq: seq + i + 1, demandType: m.demandType, demandId: m.demandId, demandLineId: m.lineId,
        demandRef: m.ref, itemId: m.itemId, plannedQty: m.quantity, servedQty: 0, status: 'planned' as const, dueDate: m.dueDate, createdBy: scope.userId,
      })));
      await auditOf(sql, scope, 'warehouse_task', task.id, existing ? 'cross_dock_extended' : 'cross_dock_planned', { quantity: total, lines: group.length }, task.number);
      created.push({ id: task.id, number: task.number, sku: p.sku, quantity: total, from: p.code, lines: group.map((m) => ({ ref: m.ref, quantity: m.quantity })), merged: !!existing });
    }
    return { created, skipped };
  }

  /**
   * Bay positions and waiting demand for the warehouse, matched greedily: demand in serving order (due date, then
   * priority, then age), each line first covered by free shelf stock, the rest from bay stock earliest expiry first.
   */
  private async match(sql: SqlExecutor, workspaceId: string, warehouseId: string, settings: Settings, includeSales: boolean) {
    const positions = await sql.query<Position>(
      `SELECT x.*, greatest(x.free - x.promised + CASE WHEN $3::boolean THEN x."openPutaway" ELSE 0 END, 0)::float AS available FROM (
         SELECT b.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, b.location_id AS "locationId", l.full_code AS code,
                b.batch_id AS "batchId", bt.batch_no AS "batchNo", bt.expiry_date::text AS "expiryDate", (b.on_hand - b.reserved)::float AS free,
                coalesce((SELECT sum(t.quantity - t.done_qty) FROM scm_warehouse_tasks t WHERE t.status IN ('open','assigned','in_progress')
                           AND t.item_id = b.item_id AND t.from_location_id = b.location_id AND t.batch_id IS NOT DISTINCT FROM b.batch_id), 0)::float AS promised,
                coalesce((SELECT sum(t.quantity) FROM scm_warehouse_tasks t WHERE t.kind = 'putaway' AND t.status = 'open' AND t.assigned_to IS NULL
                           AND t.item_id = b.item_id AND t.from_location_id = b.location_id AND t.batch_id IS NOT DISTINCT FROM b.batch_id), 0)::float AS "openPutaway"
           FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id AND l.kind = 'receiving' JOIN scm_items i ON i.id = b.item_id
           LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_batches bt ON bt.id = b.batch_id
          WHERE b.workspace_id = $1 AND b.warehouse_id = $2 AND b.variant_id IS NULL AND b.on_hand - b.reserved > 0
            AND (bt.expiry_date IS NULL OR bt.expiry_date >= CURRENT_DATE)
       ) x ORDER BY x.sku, x."expiryDate" NULLS LAST, x.code`,
      [workspaceId, warehouseId, settings.takeOverPutaway],
    );
    const items = [...new Set(positions.map((p) => p.itemId))];
    if (!items.length) return { positions, demand: [] as Demand[], matches: [] as Match[] };

    const demand: Demand[] = [];
    const p = new Params([workspaceId, warehouseId, items, settings.horizonDays]);
    if (includeSales && settings.demandTypes.includes('sales_order')) {
      demand.push(...await sql.query<Demand>(
        `SELECT 'sales_order' AS "demandType", o.id AS "demandId", l.id AS "lineId", o.number AS ref, c.name AS party, l.item_id AS "itemId",
                o.priority, o.requested_date::text AS "dueDate", o.created_at::text AS "createdAt",
                (l.quantity - l.delivered_qty - ${RESERVED_SQL('l')} - ${PLANNED_SQL('sales_order', 'l.id')})::float AS open
           FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.warehouse_id = $2 AND l.item_id = ANY($3::uuid[]) AND o.status = 'confirmed' AND NOT o.closed_short
            AND ${STOCK_LINE_SQL('l')} AND (o.requested_date IS NULL OR o.requested_date <= CURRENT_DATE + $4::int)
            AND l.quantity - l.delivered_qty - ${RESERVED_SQL('l')} - ${PLANNED_SQL('sales_order', 'l.id')} > 0.00005`,
        p.values,
      ));
    }
    if (settings.demandTypes.includes('requisition')) {
      demand.push(...await sql.query<Demand>(
        `SELECT 'requisition' AS "demandType", r.id AS "demandId", rl.id AS "lineId", r.number AS ref,
                coalesce(nullif(trim(concat_ws(' ', e.first_name, e.last_name)), ''), r.title) AS party, rl.item_id AS "itemId",
                ${REQ_PRIORITY_SQL} AS priority, coalesce(rl.required_by, r.required_by)::text AS "dueDate", r.created_at::text AS "createdAt",
                (rl.quantity - rl.reserved_qty - rl.issued_qty - ${PLANNED_SQL('requisition', 'rl.id')})::float AS open
           FROM scm_requisition_lines rl JOIN scm_requisitions r ON r.id = rl.requisition_id
           LEFT JOIN peo_employees e ON e.id = r.requester_employee_id
          WHERE r.workspace_id = $1 AND r.delivery_warehouse_id = $2 AND rl.item_id = ANY($3::uuid[]) AND ${OPEN_REQUISITION_SQL}
            AND (coalesce(rl.required_by, r.required_by) IS NULL OR coalesce(rl.required_by, r.required_by) <= CURRENT_DATE + $4::int)
            AND rl.quantity - rl.reserved_qty - rl.issued_qty - ${PLANNED_SQL('requisition', 'rl.id')} > 0.00005`,
        p.values,
      ));
    }
    demand.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));

    const shelf = new Map<string, number>();
    for (const row of await sql.query<{ itemId: string; free: number }>(
      `SELECT i.id AS "itemId", ${AVAILABLE_SQL('i.id', '$2::uuid')}::float AS free FROM scm_items i WHERE i.workspace_id = $1 AND i.id = ANY($3::uuid[])`,
      [workspaceId, warehouseId, items],
    )) shelf.set(row.itemId, qty(row.free));

    const left = new Map(positions.map((pos) => [key(pos), pos.available]));
    const matches: Match[] = [];
    for (const d of demand) {
      const fromShelf = Math.min(d.open, shelf.get(d.itemId) ?? 0);
      shelf.set(d.itemId, qty((shelf.get(d.itemId) ?? 0) - fromShelf));
      let need = qty(d.open - fromShelf);
      for (const pos of positions) {
        if (need <= 0) break;
        if (pos.itemId !== d.itemId) continue;
        const k = key(pos);
        const take = qty(Math.min(need, left.get(k) ?? 0));
        if (take <= 0) continue;
        left.set(k, qty((left.get(k) ?? 0) - take));
        need = qty(need - take);
        matches.push({ ...d, positionKey: k, locationId: pos.locationId, batchId: pos.batchId, quantity: take, coveredByShelf: qty(fromShelf) });
      }
    }
    return { positions, demand, matches };
  }

  // --- settlement (called by the task queue) ----------------------------------------------------

  /** Reserves what reached the staging bin for each planned line, in plan order, capped by what the line still needs. */
  private async settleTx(tx: OrmTx, scope: SupplyScope, task: ScmWarehouseTaskRecord, moved: number, to: string | null) {
    const { em, sql } = tx;
    const allocations = await em.find(ScmCrossDockAllocationRecord, { where: { taskId: task.id, status: 'planned' }, order: { seq: 'ASC' }, lock: { mode: 'pessimistic_write' } });
    let left = qty(moved);
    const ctx = scopePostContext(scope);
    const outcome: { ref: string; served: number }[] = [];
    for (const a of allocations) {
      let served = 0;
      if (left > 0 && to) {
        const want = qty(Math.min(a.plannedQty, left));
        if (a.demandType === 'sales_order') {
          const [line] = await sql.query<{ open: number; number: string }>(
            `SELECT (l.quantity - l.delivered_qty - ${RESERVED_SQL('l')})::float AS open, o.number
               FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
              WHERE l.id = $1 AND o.status = 'confirmed' AND NOT o.closed_short FOR UPDATE OF o`,
            [a.demandLineId],
          );
          const cap = qty(Math.min(want, line?.open ?? 0));
          if (line && cap > 0) {
            const got = await this.sales.reserve(sql, scope, { id: a.demandId, number: line.number, warehouseId: task.warehouseId },
              [{ lineId: a.demandLineId, itemId: a.itemId, quantity: cap }], { locationId: to, batchId: task.batchId });
            served = got.get(a.demandLineId) ?? 0;
          }
        } else {
          const result = await this.stock.serveRequestsTx(sql, ctx, a.itemId, task.warehouseId, want, {
            lines: [{ lineId: a.demandLineId, quantity: want }], at: { locationId: to, batchId: task.batchId },
          });
          served = result.served.get(a.demandLineId) ?? 0;
        }
      }
      served = qty(served);
      left = qty(left - served);
      await em.update(ScmCrossDockAllocationRecord, { id: a.id }, {
        servedQty: served, status: served <= 0 ? 'unserved' : served + 1e-9 < a.plannedQty ? 'partial' : 'served', servedAt: new Date(),
        note: served + 1e-9 < a.plannedQty ? (left <= 0 ? 'Less arrived in staging than planned' : 'The line needed less by the time the stock arrived') : null,
      });
      outcome.push({ ref: a.demandRef, served });
    }
    await auditOf(sql, scope, 'warehouse_task', task.id, 'cross_dock_settled', { moved, leftInStaging: left, outcome }, task.number);
    return { outcome, leftInStaging: left };
  }

  private async cancelTx(tx: OrmTx, task: ScmWarehouseTaskRecord, reason: string) {
    await tx.em.update(ScmCrossDockAllocationRecord, { taskId: task.id, status: 'planned' }, { status: 'cancelled', note: reason.slice(0, 500) });
  }

  // --- flows ---------------------------------------------------------------------------------

  /** Cross-dock tasks with what each is for and how it was served. */
  flows(actor: Actor, workspaceId: string, q: z.infer<typeof crossDockFlowQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId);
      const statuses = q.status === 'live' ? [...LIVE] : q.status === 'all' ? [...LIVE, 'done', 'cancelled'] : [q.status];
      const where = { workspaceId, kind: 'cross_dock' as const, status: In(statuses), ...(q.warehouseId ? { warehouseId: q.warehouseId } : {}) };
      const [tasks, total] = await em.findAndCount(ScmWarehouseTaskRecord, {
        where, order: { createdAt: 'DESC' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize,
      });
      const ids = tasks.map((t) => t.id);
      const allocations = ids.length ? await em.find(ScmCrossDockAllocationRecord, { where: { taskId: In(ids) }, order: { seq: 'ASC' } }) : [];
      const refs = ids.length ? await sql.query<{ id: string; sku: string; itemName: string; uom: string | null; fromCode: string | null; toCode: string | null; assigneeName: string | null }>(
        `SELECT t.id, i.sku, i.name AS "itemName", u.code AS uom, fl.full_code AS "fromCode", tl.full_code AS "toCode",
                nullif(trim(concat_ws(' ', au.first_name, au.last_name)), '') AS "assigneeName"
           FROM scm_warehouse_tasks t JOIN scm_items i ON i.id = t.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
           LEFT JOIN scm_locations fl ON fl.id = t.from_location_id LEFT JOIN scm_locations tl ON tl.id = t.to_location_id
           LEFT JOIN core_users au ON au.id = t.assigned_to
          WHERE t.id = ANY($1::uuid[])`,
        [ids],
      ) : [];
      const seeSales = this.ctx.access.can(scope, SALES, AccessLevel.READ);
      const info = new Map(refs.map((r) => [r.id, r]));
      return {
        items: tasks.map((t) => ({
          id: t.id, number: t.number, status: t.status, priority: t.priority, warehouseId: t.warehouseId, itemId: t.itemId, batchId: t.batchId,
          quantity: t.quantity, doneQty: t.doneQty, assignedTo: t.assignedTo, createdAt: t.createdAt, completedAt: t.completedAt,
          shortReason: t.shortReason, cancelReason: t.cancelReason, ...info.get(t.id),
          allocations: allocations.filter((a) => a.taskId === t.id).map((a) => ({
            id: a.id, seq: a.seq, demandType: a.demandType, demandId: a.demandId, demandLineId: a.demandLineId,
            ref: a.demandType === 'sales_order' && !seeSales ? 'Sales order' : a.demandRef,
            plannedQty: a.plannedQty, servedQty: a.servedQty, status: a.status, dueDate: a.dueDate, note: a.note, servedAt: a.servedAt,
          })),
        })),
        total, page: q.page, pageSize: q.pageSize,
      };
    });
  }

  // --- helpers ---------------------------------------------------------------------------------

  private pick(row: ScmCrossDockSettingsRecord | null): Settings {
    if (!row) return { ...DEFAULTS };
    return { isEnabled: row.isEnabled, stagingLocationId: row.stagingLocationId, demandTypes: row.demandTypes, horizonDays: row.horizonDays, autoPlan: row.autoPlan, takeOverPutaway: row.takeOverPutaway };
  }

  private async warehouse(sql: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await sql.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
  }
}

function key(p: { locationId: string; itemId: string; batchId: string | null }) {
  return `${p.locationId}:${p.itemId}:${p.batchId ?? ''}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function truncate(s: string, n = 200) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
