import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import { ensureBatch, type Movement, type StockLedger, upsertSerials } from '../../supply/ledger.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, MFG_PREFIXES, MFG_SLUGS as M, mfgAudit, ORDER_SOURCE, recostOrderOperations } from '../common.js';

const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
const STATUSES = ['draft', 'released', 'in_progress', 'completed', 'cancelled'] as const;
type Status = (typeof STATUSES)[number];

export const orderBody = z.object({
  itemId: z.string().uuid(),
  bomId: z.string().uuid().nullable().optional(),
  quantity: z.coerce.number().gt(0).max(1e9),
  warehouseId: z.string().uuid(),
  priority: z.enum(PRIORITIES).default('normal'),
  plannedStart: z.string().regex(ISO_DATE).nullable().optional(),
  dueDate: z.string().regex(ISO_DATE).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  release: z.boolean().default(false),
});
export const orderPatch = orderBody.omit({ itemId: true, release: true }).partial();
export const orderListQuery = z.object({
  status: z.enum([...STATUSES, 'open', 'late']).optional(),
  itemId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const issueBody = z.object({
  all: z.boolean().default(false),
  lines: z.array(z.object({ materialId: z.string().uuid(), quantity: z.coerce.number().refine((v) => v !== 0, 'Quantity cannot be zero') })).max(300).default([]),
});
export const operationLogBody = z.object({
  minutes: z.coerce.number().min(0).max(100000).default(0),
  status: z.enum(['pending', 'in_progress', 'done']).optional(),
});
export const outputBody = z.object({
  quantity: z.coerce.number().min(0).max(1e9),
  scrapQty: z.coerce.number().min(0).max(1e9).default(0),
  backflush: z.boolean().default(true),
  complete: z.boolean().default(false),
  /** Finished-goods lot; batch-tracked products default to the order number. */
  batchNo: z.string().trim().min(1).max(80).nullable().optional(),
  expiryDate: z.string().regex(ISO_DATE).nullable().optional(),
  serialNos: z.array(z.string().trim().min(1).max(120)).max(5000).optional(),
});

/** Runs inside the release transaction (quality checks, schedules); a throw rolls the release back. */
export type ReleaseHook = (tx: SqlExecutor, scope: SupplyScope, orderId: string) => Promise<void>;

type OrderRow = {
  id: string;
  number: string;
  itemId: string;
  bomId: string;
  warehouseId: string;
  quantity: number;
  producedQty: number;
  scrappedQty: number;
  status: Status;
  materialCost: number;
  operationCost: number;
  outputValue: number;
};

type MaterialRow = { id: string; itemId: string; sku: string; requiredQty: number; issuedQty: number; issuedValue: number };

const ORDER_COLUMNS = `o.id, o.number, o.item_id AS "itemId", o.bom_id AS "bomId", o.warehouse_id AS "warehouseId",
  o.quantity::float AS quantity, o.produced_qty::float AS "producedQty", o.scrapped_qty::float AS "scrappedQty", o.status,
  o.material_cost::float AS "materialCost", o.operation_cost::float AS "operationCost", o.output_value::float AS "outputValue"`;

/** Production orders: snapshot the BOM, issue material, record routing time, receive output at actual cost. */
export class ProductionService {
  private readonly releaseHooks: ReleaseHook[] = [];

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly ledger: StockLedger,
  ) {}

  onRelease(hook: ReleaseHook): void {
    this.releaseHooks.push(hook);
  }

  private async runReleaseHooks(tx: SqlExecutor, scope: SupplyScope, orderId: string) {
    for (const hook of this.releaseHooks) await hook(tx, scope, orderId);
  }

  // ---- reads

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = [`o.workspace_id = $1`];
      if (query.status === 'open') where.push(`o.status IN ('draft','released','in_progress')`);
      else if (query.status === 'late') where.push(`o.status IN ('draft','released','in_progress') AND o.due_date < current_date`);
      else if (query.status) where.push(`o.status = ${p.add(query.status)}`);
      if (query.itemId) where.push(`o.item_id = ${p.add(query.itemId)}`);
      if (query.q) where.push(`(o.number ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM mfg_production_orders o JOIN scm_items i ON i.id = o.item_id WHERE ${clause}`, p.values);
      const items = await tx.query(
        `SELECT o.id, o.number, o.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName", u.code AS uom,
                b.number AS "bomNumber", b.version AS "bomVersion", w.name AS "warehouseName",
                o.quantity::float AS quantity, o.produced_qty::float AS "producedQty", o.scrapped_qty::float AS "scrappedQty",
                o.status, o.priority, o.origin, o.planned_start::text AS "plannedStart", o.due_date::text AS "dueDate",
                o.material_cost::float AS "materialCost", o.operation_cost::float AS "operationCost", o.output_value::float AS "outputValue",
                (o.status IN ('draft','released','in_progress') AND o.due_date < current_date) AS late,
                EXISTS (
                  SELECT 1 FROM mfg_order_materials m
                   WHERE m.order_id = o.id AND m.required_qty > m.issued_qty
                     AND m.required_qty - m.issued_qty > coalesce((SELECT sum(s.on_hand - s.reserved) FROM scm_stock_balances s
                                                                   WHERE s.item_id = m.item_id AND s.warehouse_id = o.warehouse_id), 0)
                ) AND o.status IN ('draft','released','in_progress') AS shortage,
                o.created_at AS "createdAt"
           FROM mfg_production_orders o
           JOIN scm_items i ON i.id = o.item_id
           LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
           JOIN mfg_boms b ON b.id = o.bom_id
           JOIN scm_warehouses w ON w.id = o.warehouse_id
          WHERE ${clause}
          ORDER BY (o.status IN ('completed','cancelled')), o.due_date NULLS LAST, o.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { currency: scope.settings.baseCurrency, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async order(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async loadOrder(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [head] = await tx.query<OrderRow & Record<string, unknown>>(
      `SELECT ${ORDER_COLUMNS}, i.sku AS "itemSku", i.name AS "itemName", u.code AS uom,
              i.track_batch AS "trackBatch", i.track_serial AS "trackSerial", i.shelf_life_days AS "shelfLifeDays",
              b.number AS "bomNumber", b.version AS "bomVersion", b.output_qty::float AS "bomOutputQty",
              w.code AS "warehouseCode", w.name AS "warehouseName",
              o.priority, o.origin, o.planned_start::text AS "plannedStart", o.due_date::text AS "dueDate", o.notes,
              o.released_at AS "releasedAt", o.started_at AS "startedAt", o.completed_at AS "completedAt",
              o.created_at AS "createdAt", o.updated_at AS "updatedAt", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName",
              (o.status IN ('draft','released','in_progress') AND o.due_date < current_date) AS late
         FROM mfg_production_orders o
         JOIN scm_items i ON i.id = o.item_id
         LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
         JOIN mfg_boms b ON b.id = o.bom_id
         JOIN scm_warehouses w ON w.id = o.warehouse_id
         LEFT JOIN core_users cu ON cu.id = o.created_by
        WHERE o.id = $1 AND o.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!head) throw new NotFoundError('Production order', id);
    const materials = await tx.query<{ requiredQty: number; issuedQty: number; unitCost: number }>(
      `SELECT m.id, m.line_no AS "lineNo", m.item_id AS "itemId", i.sku, i.name, u.code AS uom,
              m.required_qty::float AS "requiredQty", m.issued_qty::float AS "issuedQty", m.issued_value::float AS "issuedValue",
              coalesce(nullif(i.average_cost, 0), i.standard_cost)::float AS "unitCost",
              coalesce((SELECT sum(s.on_hand - s.reserved) FROM scm_stock_balances s WHERE s.item_id = m.item_id AND s.warehouse_id = $2), 0)::float AS available
         FROM mfg_order_materials m JOIN scm_items i ON i.id = m.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE m.order_id = $1 ORDER BY m.line_no`,
      [id, head.warehouseId],
    );
    const operations = await tx.query<{ plannedMinutes: number; actualMinutes: number; costPerHour: number }>(
      `SELECT op.id, op.seq, op.name, op.work_center_id AS "workCenterId", w.code AS "workCenterCode", w.name AS "workCenterName",
              op.planned_minutes::float AS "plannedMinutes", op.actual_minutes::float AS "actualMinutes",
              op.cost_per_hour::float AS "costPerHour", op.status, op.started_at AS "startedAt", op.finished_at AS "finishedAt"
         FROM mfg_order_operations op JOIN mfg_work_centers w ON w.id = op.work_center_id
        WHERE op.order_id = $1 ORDER BY op.seq`,
      [id],
    );
    const movements = await tx.query(
      `SELECT l.id, l.occurred_at AS "occurredAt", l.movement_type AS "movementType", i.sku, i.name,
              l.quantity::float AS quantity, l.unit_cost::float AS "unitCost", l.total_value::float AS "totalValue", l.reason
         FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id
        WHERE l.workspace_id = $1 AND l.source_type = $2 AND l.source_id = $3
        ORDER BY l.seq DESC LIMIT 200`,
      [scope.workspaceId, ORDER_SOURCE, id],
    );
    const plannedMaterial = materials.reduce((s, m) => s + m.requiredQty * m.unitCost, 0);
    const plannedOperation = operations.reduce((s, o) => s + (o.plannedMinutes / 60) * o.costPerHour, 0);
    const wip = head.materialCost + head.operationCost - head.outputValue;
    return {
      ...head,
      currency: scope.settings.baseCurrency,
      materials: materials.map((m) => ({ ...m, remainingQty: qty(Math.max(0, m.requiredQty - m.issuedQty)) })),
      operations: operations.map((o) => ({ ...o, actualCost: money((o.actualMinutes / 60) * o.costPerHour) })),
      movements,
      costs: {
        plannedMaterial: money(plannedMaterial),
        plannedOperation: money(plannedOperation),
        plannedTotal: money(plannedMaterial + plannedOperation),
        plannedUnit: head.quantity > 0 ? money((plannedMaterial + plannedOperation) / head.quantity) : 0,
        actualMaterial: money(head.materialCost),
        actualOperation: money(head.operationCost),
        actualTotal: money(head.materialCost + head.operationCost),
        outputValue: money(head.outputValue),
        wip: head.status === 'completed' ? 0 : money(wip),
        variance: head.status === 'completed' ? money(wip) : 0,
      },
    };
  }

  // ---- lifecycle

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<OrderRow> {
    const rows = await tx.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM mfg_production_orders o WHERE o.id = $1 AND o.workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Production order', id);
    return rows[0];
  }

  private expect(order: OrderRow, allowed: readonly Status[], action: string) {
    if (!allowed.includes(order.status)) {
      throw new ConflictError('MFG_ORDER_STATE', `Cannot ${action} an order that is ${order.status.replace('_', ' ')}`);
    }
  }

  private async resolveBom(tx: SqlExecutor, workspaceId: string, itemId: string, bomId: string | null | undefined) {
    const rows = await tx.query<{ id: string; outputQty: number; status: string }>(
      bomId
        ? `SELECT id, output_qty::float AS "outputQty", status FROM mfg_boms WHERE id = $1 AND item_id = $2 AND workspace_id = $3`
        : `SELECT id, output_qty::float AS "outputQty", status FROM mfg_boms WHERE item_id = $2 AND workspace_id = $3 AND is_default AND $1::uuid IS NULL`,
      [bomId ?? null, itemId, workspaceId],
    );
    const bom = rows[0];
    if (!bom) throw new ValidationError({ bomId: bomId ? 'That BOM is not for this product' : 'This product has no active default BOM' });
    if (bom.status !== 'active') throw new ValidationError({ bomId: 'Only active BOMs can be produced' });
    return bom;
  }

  /** Replaces the material and routing snapshot for `quantity` units from the BOM. */
  private async snapshot(tx: SqlExecutor, workspaceId: string, orderId: string, bom: { id: string; outputQty: number }, quantity: number) {
    const factor = quantity / bom.outputQty;
    await tx.query(`DELETE FROM mfg_order_materials WHERE order_id = $1`, [orderId]);
    await tx.query(`DELETE FROM mfg_order_operations WHERE order_id = $1`, [orderId]);
    await tx.query(
      `INSERT INTO mfg_order_materials (id, order_id, workspace_id, line_no, item_id, required_qty)
       SELECT gen_random_uuid(), $1, $2, c.line_no, c.item_id, round(c.quantity * (1 + c.scrap_pct / 100) * $4::numeric, 4)
         FROM mfg_bom_components c WHERE c.bom_id = $3`,
      [orderId, workspaceId, bom.id, factor],
    );
    await tx.query(
      `INSERT INTO mfg_order_operations (id, order_id, workspace_id, seq, name, work_center_id, planned_minutes, cost_per_hour)
       SELECT gen_random_uuid(), $1, $2, o.seq, o.name, o.work_center_id,
              round((o.setup_minutes + o.run_minutes * $4::numeric) * 100 / w.efficiency_pct, 2), w.cost_per_hour
         FROM mfg_bom_operations o JOIN mfg_work_centers w ON w.id = o.work_center_id WHERE o.bom_id = $3`,
      [orderId, workspaceId, bom.id, quantity],
    );
  }

  async createOrder(actor: Actor, workspaceId: string, body: z.infer<typeof orderBody>, origin: 'manual' | 'planning' = 'manual') {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const id = await this.insertOrder(tx, scope, body, origin);
      return this.loadOrder(tx, scope, id);
    });
  }

  async insertOrder(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof orderBody>, origin: 'manual' | 'planning') {
    const wh = await tx.query(`SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status = 'active'`, [body.warehouseId, scope.workspaceId]);
    if (!wh.length) throw new ValidationError({ warehouseId: 'Pick an active warehouse' });
    if (body.plannedStart && body.dueDate && body.dueDate < body.plannedStart) throw new ValidationError({ dueDate: 'Due date is before the planned start' });
    const bom = await this.resolveBom(tx, scope.workspaceId, body.itemId, body.bomId);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'mfg_order', MFG_PREFIXES);
    await tx.query(
      `INSERT INTO mfg_production_orders (id, organization_id, workspace_id, number, item_id, bom_id, warehouse_id, quantity, status,
                                          priority, origin, planned_start, due_date, notes, released_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id, scope.organizationId, scope.workspaceId, number, body.itemId, bom.id, body.warehouseId, body.quantity,
        body.release ? 'released' : 'draft', body.priority, origin, body.plannedStart ?? null, body.dueDate ?? null,
        body.notes ?? null, body.release ? new Date() : null, scope.userId,
      ],
    );
    await this.snapshot(tx, scope.workspaceId, id, bom, body.quantity);
    await mfgAudit(tx, scope, 'mfg_production_order', id, 'created', { quantity: body.quantity, origin, released: body.release }, number);
    if (body.release) await this.runReleaseHooks(tx, scope, id);
    return id;
  }

  async updateOrder(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof orderPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft', 'released', 'in_progress'], 'edit');
      const structural = body.quantity !== undefined || body.bomId !== undefined || body.warehouseId !== undefined;
      if (structural && order.status !== 'draft') throw new ConflictError('MFG_ORDER_LOCKED', 'Quantity, BOM and warehouse can only change while the order is a draft');
      if (body.warehouseId) {
        const wh = await tx.query(`SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status = 'active'`, [body.warehouseId, workspaceId]);
        if (!wh.length) throw new ValidationError({ warehouseId: 'Pick an active warehouse' });
      }
      const p = new Params([id]);
      const sets = Object.entries({
        quantity: body.quantity, warehouse_id: body.warehouseId, priority: body.priority,
        planned_start: body.plannedStart, due_date: body.dueDate, notes: body.notes,
      }).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${p.add(v)}`);
      if (body.quantity !== undefined || body.bomId !== undefined) {
        const bom = await this.resolveBom(tx, workspaceId, order.itemId, body.bomId ?? order.bomId);
        sets.push(`bom_id = ${p.add(bom.id)}`);
        await this.snapshot(tx, workspaceId, id, bom, body.quantity ?? order.quantity);
      }
      await tx.query(`UPDATE mfg_production_orders SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1`, p.values);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'updated', body, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  /** Re-points draft orders from one BOM version to another and re-snapshots them (engineering change roll-out). */
  async rebomDraftsTx(tx: SqlExecutor, scope: SupplyScope, fromBomId: string, toBomId: string): Promise<string[]> {
    const drafts = await tx.query<{ id: string; number: string; itemId: string; quantity: number }>(
      `SELECT id, number, item_id AS "itemId", quantity::float AS quantity FROM mfg_production_orders
        WHERE bom_id = $1 AND workspace_id = $2 AND status = 'draft' ORDER BY id FOR UPDATE`,
      [fromBomId, scope.workspaceId],
    );
    for (const d of drafts) {
      const bom = await this.resolveBom(tx, scope.workspaceId, d.itemId, toBomId);
      await tx.query(`UPDATE mfg_production_orders SET bom_id = $2, updated_at = now() WHERE id = $1`, [d.id, bom.id]);
      await this.snapshot(tx, scope.workspaceId, d.id, bom, d.quantity);
      await mfgAudit(tx, scope, 'mfg_production_order', d.id, 'bom_changed', { fromBomId, toBomId }, d.number);
    }
    return drafts.map((d) => d.number);
  }

  async deleteOrder(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft'], 'delete');
      await tx.query(`DELETE FROM mfg_production_orders WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'deleted', {}, order.number);
      return { id, deleted: true };
    });
  }

  async release(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft'], 'released', 'release', `released_at = now()`);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['draft', 'released', 'in_progress'], 'cancel');
      const [issued] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM mfg_order_materials WHERE order_id = $1 AND issued_qty <> 0`, [id]);
      if (order.producedQty > 0) throw new ConflictError('MFG_ORDER_HAS_OUTPUT', 'Output was already received; close the order instead');
      if ((issued?.n ?? 0) > 0) throw new ConflictError('MFG_ORDER_HAS_ISSUES', 'Return the issued material to stock before cancelling');
      await tx.query(`UPDATE mfg_production_orders SET status = 'cancelled', completed_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'cancelled', {}, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  /** Closes a started order short: the remaining WIP is written off as a production variance. */
  async close(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['released', 'in_progress'], 'close');
      if (order.producedQty <= 0) throw new ConflictError('MFG_ORDER_NO_OUTPUT', 'Report some output first, or cancel the order');
      await tx.query(`UPDATE mfg_production_orders SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'closed', { variance: money(order.materialCost + order.operationCost - order.outputValue) }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async transition(actor: Actor, workspaceId: string, id: string, from: Status[], to: Status, action: string, extra = '') {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, from, action);
      await tx.query(`UPDATE mfg_production_orders SET status = $2${extra ? `, ${extra}` : ''}, updated_at = now() WHERE id = $1`, [id, to]);
      await mfgAudit(tx, scope, 'mfg_production_order', id, action, {}, order.number);
      if (to === 'released') await this.runReleaseHooks(tx, scope, id);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async markStarted(tx: SqlExecutor, order: OrderRow) {
    if (order.status === 'released') {
      await tx.query(`UPDATE mfg_production_orders SET status = 'in_progress', started_at = coalesce(started_at, now()), updated_at = now() WHERE id = $1`, [order.id]);
      order.status = 'in_progress';
    }
  }

  private postContext(scope: SupplyScope) {
    return { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, settings: scope.settings };
  }

  /** Posts material movements (negative = issue, positive = return) and books their value on the order. */
  private async moveMaterials(tx: SqlExecutor, scope: SupplyScope, order: OrderRow, moves: { material: MaterialRow; quantity: number }[], issueReason?: string) {
    const movements: Movement[] = [];
    const owner: number[] = [];
    for (const [i, { material, quantity }] of moves.entries()) {
      const base = {
        itemId: material.itemId,
        warehouseId: order.warehouseId,
        bucket: 'on_hand' as const,
        movementType: quantity > 0 ? ('consumption' as const) : ('receipt' as const),
        reasonCode: 'consumption' as const,
        reason: quantity > 0 ? (issueReason ?? `Issued to production order ${order.number}`) : `Returned from production order ${order.number}`,
        sourceType: ORDER_SOURCE,
        sourceId: order.id,
        sourceLineId: material.id,
        sourceRef: order.number,
      };
      if (quantity < 0) {
        movements.push({ ...base, quantity: qty(-quantity), unitCost: material.issuedQty > 0 ? material.issuedValue / material.issuedQty : null });
        owner.push(i);
        continue;
      }
      for (const pick of await this.allocate(tx, scope, order.warehouseId, material, quantity)) {
        movements.push({ ...base, locationId: pick.locationId, batchId: pick.batchId, quantity: qty(-pick.quantity) });
        owner.push(i);
      }
    }
    const posted = await this.ledger.post(tx, this.postContext(scope), movements);
    const values = moves.map(() => 0);
    posted.forEach((line, j) => {
      const k = owner[j]!;
      values[k] = (values[k] ?? 0) - line.totalValue;
    });
    let total = 0;
    for (const [i, move] of moves.entries()) {
      const value = money(values[i]!);
      total += value;
      await tx.query(
        `UPDATE mfg_order_materials SET issued_qty = issued_qty + $2, issued_value = issued_value + $3 WHERE id = $1`,
        [move.material.id, qty(move.quantity), value],
      );
    }
    await tx.query(`UPDATE mfg_production_orders SET material_cost = material_cost + $2, updated_at = now() WHERE id = $1`, [order.id, money(total)]);
    order.materialCost += money(total);
    return money(total);
  }

  /** Splits an issue across the bins and batches holding unreserved stock (earliest-expiring batches first). */
  private async allocate(tx: SqlExecutor, scope: SupplyScope, warehouseId: string, material: MaterialRow, quantity: number) {
    const rows = await tx.query<{ locationId: string | null; batchId: string | null; free: number }>(
      `SELECT s.location_id AS "locationId", s.batch_id AS "batchId", (s.on_hand - s.reserved)::float AS free
         FROM scm_stock_balances s LEFT JOIN scm_batches b ON b.id = s.batch_id
        WHERE s.item_id = $1 AND s.warehouse_id = $2 AND s.variant_id IS NULL AND s.on_hand - s.reserved > 0
        ORDER BY b.expiry_date NULLS LAST, (s.location_id IS NULL), s.on_hand - s.reserved DESC`,
      [material.itemId, warehouseId],
    );
    const picks: { locationId: string | null; batchId: string | null; quantity: number }[] = [];
    let left = quantity;
    for (const row of rows) {
      if (left <= 0) break;
      const take = qty(Math.min(left, row.free));
      picks.push({ locationId: row.locationId, batchId: row.batchId, quantity: take });
      left = qty(left - take);
    }
    if (left > 0) {
      if (!scope.settings.allowNegativeStock) {
        throw new ConflictError('INSUFFICIENT_STOCK', `Not enough ${material.sku} in this warehouse: short by ${left}`, { itemId: material.itemId, shortBy: left });
      }
      picks.push({ locationId: null, batchId: null, quantity: left });
    }
    return picks;
  }

  private materials(tx: SqlExecutor, orderId: string) {
    return tx.query<MaterialRow>(
      `SELECT m.id, m.item_id AS "itemId", i.sku, m.required_qty::float AS "requiredQty", m.issued_qty::float AS "issuedQty", m.issued_value::float AS "issuedValue"
         FROM mfg_order_materials m JOIN scm_items i ON i.id = m.item_id WHERE m.order_id = $1 ORDER BY m.line_no FOR UPDATE OF m`,
      [orderId],
    );
  }

  /**
   * Issues order materials inside a caller's transaction (e.g. components shipped to a
   * subcontractor). Returns the value issued per material line.
   */
  async issueMaterialsTx(tx: SqlExecutor, scope: SupplyScope, orderId: string, lines: { materialId: string; quantity: number }[], reason: string) {
    const order = await this.lock(tx, scope.workspaceId, orderId);
    this.expect(order, ['released', 'in_progress'], 'issue material to');
    const byId = new Map((await this.materials(tx, orderId)).map((m) => [m.id, m]));
    const moves = lines.map((l, i) => {
      const material = byId.get(l.materialId);
      if (!material) throw new ValidationError({ [`materials.${i}.materialId`]: 'Not a material of this order' });
      return { material, quantity: l.quantity };
    }).filter((m) => m.quantity > 0);
    if (!moves.length) return new Map<string, number>();
    await this.markStarted(tx, order);
    const before = new Map(moves.map((m) => [m.material.id, m.material.issuedValue]));
    await this.moveMaterials(tx, scope, order, moves, reason);
    const after = await tx.query<{ id: string; issuedValue: number }>(
      `SELECT id, issued_value::float AS "issuedValue" FROM mfg_order_materials WHERE id = ANY($1::uuid[])`,
      [moves.map((m) => m.material.id)],
    );
    return new Map(after.map((r) => [r.id, money(r.issuedValue - (before.get(r.id) ?? 0))]));
  }

  async issue(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof issueBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['released', 'in_progress'], 'issue material to');
      const materials = await this.materials(tx, id);
      const byId = new Map(materials.map((m) => [m.id, m]));
      const moves: { material: MaterialRow; quantity: number }[] = [];
      if (body.all) {
        for (const m of materials) {
          const remaining = qty(m.requiredQty - m.issuedQty);
          if (remaining > 0) moves.push({ material: m, quantity: remaining });
        }
      } else {
        for (const [i, line] of body.lines.entries()) {
          const material = byId.get(line.materialId);
          if (!material) throw new ValidationError({ [`lines.${i}.materialId`]: 'Not a material of this order' });
          if (line.quantity < 0 && -line.quantity > material.issuedQty + 1e-9) {
            throw new ValidationError({ [`lines.${i}.quantity`]: `Only ${material.issuedQty} of ${material.sku} was issued` });
          }
          moves.push({ material, quantity: line.quantity });
        }
      }
      if (!moves.length) throw new ValidationError({ lines: 'Nothing left to issue' });
      await this.markStarted(tx, order);
      const value = await this.moveMaterials(tx, scope, order, moves);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'material_issued', { lines: moves.length, value }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  async logOperation(actor: Actor, workspaceId: string, id: string, operationId: string, body: z.infer<typeof operationLogBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['released', 'in_progress'], 'record time on');
      const ops = await tx.query<{ id: string }>(`SELECT id FROM mfg_order_operations WHERE id = $1 AND order_id = $2`, [operationId, id]);
      if (!ops[0]) throw new NotFoundError('Operation', operationId);
      await this.markStarted(tx, order);
      const status = body.status ?? (body.minutes > 0 ? 'in_progress' : undefined);
      await tx.query(
        `UPDATE mfg_order_operations
            SET actual_minutes = actual_minutes + $2,
                status = coalesce($3, status),
                started_at = CASE WHEN coalesce($3, status) <> 'pending' THEN coalesce(started_at, now()) ELSE started_at END,
                finished_at = CASE WHEN coalesce($3, status) = 'done' THEN coalesce(finished_at, now()) ELSE NULL END
          WHERE id = $1`,
        [operationId, body.minutes, status ?? null],
      );
      await this.recostOperations(tx, order);
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'operation_logged', { operationId, minutes: body.minutes, status }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }

  private async recostOperations(tx: SqlExecutor, order: OrderRow) {
    order.operationCost = await recostOrderOperations(tx, order.id);
  }

  /**
   * Receives finished goods at actual cost. Backflush issues the material share for the
   * reported quantity and books planned routing time for operations nobody logged.
   */
  async reportOutput(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof outputBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.orders);
      const order = await this.lock(tx, workspaceId, id);
      this.expect(order, ['released', 'in_progress'], 'report output on');
      if (body.quantity <= 0 && body.scrapQty <= 0 && !body.complete) throw new ValidationError({ quantity: 'Report a produced or scrapped quantity' });
      await this.markStarted(tx, order);

      const producedAfter = qty(order.producedQty + body.quantity);
      const scrappedAfter = qty(order.scrappedQty + body.scrapQty);
      const finishing = body.complete || producedAfter >= order.quantity;
      const progress = finishing ? 1 : Math.min(1, (producedAfter + scrappedAfter) / order.quantity);

      if (body.backflush) {
        const moves = (await this.materials(tx, id))
          .map((m) => ({ material: m, quantity: qty(m.requiredQty * progress - m.issuedQty) }))
          .filter((m) => m.quantity > 0);
        if (moves.length) await this.moveMaterials(tx, scope, order, moves);
        await tx.query(
          `UPDATE mfg_order_operations
              SET actual_minutes = greatest(actual_minutes, round(planned_minutes * $2::numeric, 2)),
                  status = CASE WHEN $2::numeric >= 1 THEN 'done' WHEN status = 'pending' THEN 'in_progress' ELSE status END,
                  started_at = coalesce(started_at, now()),
                  finished_at = CASE WHEN $2::numeric >= 1 THEN coalesce(finished_at, now()) ELSE finished_at END
            WHERE order_id = $1 AND status <> 'done'`,
          [id, progress],
        );
        await this.recostOperations(tx, order);
      }

      let receiptValue = 0;
      let batchId: string | null = null;
      if (body.quantity > 0) {
        const wip = Math.max(0, order.materialCost + order.operationCost - order.outputValue);
        const spreadOver = finishing ? body.quantity : Math.max(order.quantity - order.producedQty, body.quantity);
        const unitCost = spreadOver > 0 ? wip / spreadOver : 0;
        const [product] = await tx.query<{ trackBatch: boolean; trackSerial: boolean; shelfLifeDays: number | null }>(
          `SELECT track_batch AS "trackBatch", track_serial AS "trackSerial", shelf_life_days AS "shelfLifeDays" FROM scm_items WHERE id = $1`,
          [order.itemId],
        );
        const serialNos = body.serialNos?.length ? body.serialNos : null;
        if (serialNos && serialNos.length !== body.quantity) throw new ValidationError({ serialNos: `Enter ${body.quantity} serial number(s) for this output` });
        if (product?.trackSerial && !serialNos) throw new ValidationError({ serialNos: 'This product is serial-tracked; enter a serial number for every unit' });
        if (body.batchNo || product?.trackBatch) {
          const madeOn = new Date().toISOString().slice(0, 10);
          const expiry = body.expiryDate ?? (product?.shelfLifeDays ? new Date(Date.now() + product.shelfLifeDays * 86_400_000).toISOString().slice(0, 10) : null);
          batchId = await ensureBatch(tx, scope.workspaceId, order.itemId, body.batchNo ?? order.number, { manufacturedOn: madeOn, expiryDate: expiry, sourceRef: order.number });
        }
        const [posted] = await this.ledger.post(tx, this.postContext(scope), [{
          itemId: order.itemId,
          warehouseId: order.warehouseId,
          batchId,
          bucket: 'on_hand',
          quantity: qty(body.quantity),
          unitCost: Math.round(unitCost * 10000) / 10000,
          movementType: 'receipt',
          reasonCode: 'receipt',
          reason: `Output of production order ${order.number}`,
          sourceType: ORDER_SOURCE,
          sourceId: order.id,
          sourceRef: order.number,
          serialNos,
        }]);
        if (serialNos) {
          await upsertSerials(tx, scope.workspaceId, order.itemId, serialNos, { status: 'in_stock', warehouseId: order.warehouseId, batchId, sourceRef: order.number, expect: ['new'] });
        }
        receiptValue = money(posted?.totalValue ?? 0);
      }
      await tx.query(
        `UPDATE mfg_production_orders
            SET produced_qty = $2, scrapped_qty = $3, output_value = output_value + $4,
                status = CASE WHEN $5 THEN 'completed' ELSE status END,
                completed_at = CASE WHEN $5 THEN now() ELSE completed_at END,
                updated_at = now()
          WHERE id = $1`,
        [id, producedAfter, scrappedAfter, receiptValue, finishing && producedAfter > 0],
      );
      await mfgAudit(tx, scope, 'mfg_production_order', id, 'output_reported', {
        quantity: body.quantity, scrapQty: body.scrapQty, backflush: body.backflush, value: receiptValue, completed: finishing, batchId,
      }, order.number);
      return this.loadOrder(tx, scope, id);
    });
  }
}
