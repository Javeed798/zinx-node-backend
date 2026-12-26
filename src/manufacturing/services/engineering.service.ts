import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { MFG_PREFIXES, MFG_SLUGS as M, mfgAudit } from '../common.js';

const WORK_CENTER_KINDS = ['machine', 'labour', 'line', 'cell', 'subcontract'] as const;

export const workCenterBody = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(120),
  kind: z.enum(WORK_CENTER_KINDS).default('machine'),
  warehouseId: z.string().uuid().nullable().optional(),
  hoursPerDay: z.coerce.number().gt(0).max(24).default(8),
  costPerHour: z.coerce.number().min(0).max(1e9).default(0),
  efficiencyPct: z.coerce.number().gt(0).max(200).default(100),
  description: z.string().trim().max(1000).nullable().optional(),
});
export const workCenterPatch = workCenterBody.partial().extend({ isActive: z.boolean().optional() });

const componentBody = z.object({
  itemId: z.string().uuid(),
  quantity: z.coerce.number().gt(0).max(1e9),
  scrapPct: z.coerce.number().min(0).lt(100).default(0),
  notes: z.string().trim().max(300).nullable().optional(),
});
const operationBody = z.object({
  name: z.string().trim().min(1).max(120),
  workCenterId: z.string().uuid(),
  setupMinutes: z.coerce.number().min(0).max(100000).default(0),
  runMinutes: z.coerce.number().min(0).max(100000).default(0),
  notes: z.string().trim().max(300).nullable().optional(),
});
export const bomBody = z.object({
  itemId: z.string().uuid(),
  name: z.string().trim().max(120).nullable().optional(),
  outputQty: z.coerce.number().gt(0).max(1e9).default(1),
  notes: z.string().trim().max(2000).nullable().optional(),
  components: z.array(componentBody).min(1).max(300),
  operations: z.array(operationBody).max(100).default([]),
});
export const bomPatch = bomBody.omit({ itemId: true }).partial();
export const bomListQuery = z.object({
  status: z.enum(['draft', 'active', 'archived']).optional(),
  itemId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const activateBody = z.object({ makeDefault: z.boolean().default(true) });
export const lookupQuery = z.object({ q: z.string().trim().max(200).optional(), make: z.enum(['true', 'false']).optional() });

type BomHeader = {
  id: string;
  number: string;
  itemId: string;
  itemSku: string;
  itemName: string;
  uom: string | null;
  version: number;
  name: string | null;
  outputQty: number;
  status: 'draft' | 'active' | 'archived';
  isDefault: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
};

type CostItem = { id: string; standardCost: number; averageCost: number; lastPurchasePrice: number };
type CostBom = {
  id: string;
  itemId: string;
  outputQty: number;
  components: { itemId: string; quantity: number; scrapPct: number }[];
  operations: { setupMinutes: number; runMinutes: number; costPerHour: number }[];
};

/**
 * Rolled-up standard cost per unit. Components that have a default active BOM are costed
 * through it (multi-level); bought-in components use the item's cost. Cycles fall back to item cost.
 */
export class CostModel {
  private readonly memo = new Map<string, number>();

  constructor(
    private readonly items: Map<string, CostItem>,
    private readonly defaults: Map<string, CostBom>,
    private readonly method: string,
  ) {}

  static async load(tx: SqlExecutor, workspaceId: string, method: string): Promise<CostModel> {
    const items = await tx.query<CostItem>(
      `SELECT id, standard_cost::float AS "standardCost", average_cost::float AS "averageCost",
              coalesce(last_purchase_price, 0)::float AS "lastPurchasePrice"
         FROM scm_items WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    const boms = await loadCostBoms(tx, workspaceId, `b.is_default`);
    return new CostModel(new Map(items.map((i) => [i.id, i])), new Map(boms.map((b) => [b.itemId, b])), method);
  }

  itemCost(itemId: string): number {
    const item = this.items.get(itemId);
    if (!item) return 0;
    if (this.method === 'standard') return item.standardCost || item.averageCost || item.lastPurchasePrice;
    return item.averageCost || item.standardCost || item.lastPurchasePrice;
  }

  /** Unit cost of an item: rolled up through its default BOM when it has one. */
  unitCost(itemId: string, visiting: Set<string> = new Set()): number {
    const cached = this.memo.get(itemId);
    if (cached !== undefined) return cached;
    const bom = this.defaults.get(itemId);
    if (!bom || visiting.has(itemId)) return this.itemCost(itemId);
    visiting.add(itemId);
    const cost = this.bomCost(bom, visiting).unitCost;
    visiting.delete(itemId);
    this.memo.set(itemId, cost);
    return cost;
  }

  bomCost(bom: CostBom, visiting: Set<string> = new Set([bom.itemId])) {
    const lines = bom.components.map((c) => {
      const grossQty = c.quantity * (1 + c.scrapPct / 100);
      const unit = this.unitCost(c.itemId, visiting);
      return { itemId: c.itemId, grossQty, unitCost: unit, extended: grossQty * unit, rolledUp: this.defaults.has(c.itemId) };
    });
    const operations = bom.operations.map((o) => {
      const minutes = o.setupMinutes + o.runMinutes * bom.outputQty;
      return { minutes, cost: (minutes / 60) * o.costPerHour };
    });
    const materialCost = lines.reduce((s, l) => s + l.extended, 0);
    const operationCost = operations.reduce((s, o) => s + o.cost, 0);
    const total = materialCost + operationCost;
    return {
      lines,
      operations,
      materialCost: money(materialCost),
      operationCost: money(operationCost),
      totalCost: money(total),
      unitCost: Math.round((total / bom.outputQty) * 10000) / 10000,
    };
  }
}

export async function loadCostBoms(tx: SqlExecutor, workspaceId: string, filter: string, params: unknown[] = []): Promise<CostBom[]> {
  const heads = await tx.query<{ id: string; itemId: string; outputQty: number }>(
    `SELECT b.id, b.item_id AS "itemId", b.output_qty::float AS "outputQty" FROM mfg_boms b WHERE b.workspace_id = $1 AND ${filter}`,
    [workspaceId, ...params],
  );
  if (!heads.length) return [];
  const ids = heads.map((h) => h.id);
  const comps = await tx.query<{ bomId: string; itemId: string; quantity: number; scrapPct: number }>(
    `SELECT bom_id AS "bomId", item_id AS "itemId", quantity::float AS quantity, scrap_pct::float AS "scrapPct"
       FROM mfg_bom_components WHERE bom_id = ANY($1::uuid[]) ORDER BY line_no`,
    [ids],
  );
  const ops = await tx.query<{ bomId: string; setupMinutes: number; runMinutes: number; costPerHour: number }>(
    `SELECT o.bom_id AS "bomId", o.setup_minutes::float AS "setupMinutes", o.run_minutes::float AS "runMinutes",
            w.cost_per_hour::float AS "costPerHour"
       FROM mfg_bom_operations o JOIN mfg_work_centers w ON w.id = o.work_center_id
      WHERE o.bom_id = ANY($1::uuid[]) ORDER BY o.seq`,
    [ids],
  );
  return heads.map((h) => ({
    ...h,
    components: comps.filter((c) => c.bomId === h.id),
    operations: ops.filter((o) => o.bomId === h.id),
  }));
}

/** Engineering master data: work centers and bills of materials (with routing and cost roll-up). */
export class EngineeringService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  // ---- lookups (so manufacturing users need no Supply grants to pick items and warehouses)

  async items(actor: Actor, workspaceId: string, query: z.infer<typeof lookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, M.boms);
      const p = new Params([workspaceId]);
      const where = [`i.workspace_id = $1`, `i.deleted_at IS NULL`, `i.is_active`, `i.item_type <> 'service'`];
      if (query.q) where.push(`(i.name ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))})`);
      if (query.make === 'true') where.push(`EXISTS (SELECT 1 FROM mfg_boms b WHERE b.item_id = i.id AND b.is_default)`);
      return tx.query(
        `SELECT i.id, i.sku, i.name, i.item_type AS "itemType", u.code AS uom,
                i.standard_cost::float AS "standardCost", i.average_cost::float AS "averageCost",
                EXISTS (SELECT 1 FROM mfg_boms b WHERE b.item_id = i.id AND b.is_default) AS "hasBom",
                coalesce((SELECT sum(s.on_hand - s.reserved) FROM scm_stock_balances s WHERE s.item_id = i.id), 0)::float AS available
           FROM scm_items i LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
          WHERE ${where.join(' AND ')}
          ORDER BY i.name LIMIT 200`,
        p.values,
      );
    });
  }

  async warehouses(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, M.dashboard);
      return tx.query(
        `SELECT id, code, name, is_default AS "isDefault" FROM scm_warehouses
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY is_default DESC, name`,
        [workspaceId],
      );
    });
  }

  // ---- work centers

  async workCenters(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.workCenters);
      const items = await tx.query(
        `SELECT w.id, w.code, w.name, w.kind, w.warehouse_id AS "warehouseId", wh.name AS "warehouseName",
                w.hours_per_day::float AS "hoursPerDay", w.cost_per_hour::float AS "costPerHour",
                w.efficiency_pct::float AS "efficiencyPct", w.description, w.is_active AS "isActive",
                coalesce(load.minutes, 0)::float AS "openMinutes", coalesce(load.ops, 0)::int AS "openOperations",
                (SELECT count(*) FROM mfg_bom_operations o WHERE o.work_center_id = w.id)::int AS "routingCount"
           FROM mfg_work_centers w
           LEFT JOIN scm_warehouses wh ON wh.id = w.warehouse_id
           LEFT JOIN LATERAL (
             SELECT sum(greatest(op.planned_minutes - op.actual_minutes, 0)) AS minutes, count(*) AS ops
               FROM mfg_order_operations op JOIN mfg_production_orders po ON po.id = op.order_id
              WHERE op.work_center_id = w.id AND op.status <> 'done' AND po.status IN ('released','in_progress')
           ) load ON true
          WHERE w.workspace_id = $1
          ORDER BY w.is_active DESC, w.code`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, items };
    });
  }

  private async assertWarehouse(tx: SqlExecutor, workspaceId: string, warehouseId: string | null | undefined) {
    if (!warehouseId) return;
    const rows = await tx.query(`SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [warehouseId, workspaceId]);
    if (!rows.length) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
  }

  async createWorkCenter(actor: Actor, workspaceId: string, body: z.infer<typeof workCenterBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.workCenters);
      await this.assertWarehouse(tx, workspaceId, body.warehouseId);
      await this.assertCodeFree(tx, workspaceId, body.code, null);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO mfg_work_centers (id, workspace_id, code, name, kind, warehouse_id, hours_per_day, cost_per_hour, efficiency_pct, description, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, workspaceId, body.code, body.name, body.kind, body.warehouseId ?? null, body.hoursPerDay, body.costPerHour, body.efficiencyPct, body.description ?? null, actor.userId],
      );
      await mfgAudit(tx, scope, 'mfg_work_center', id, 'created', { code: body.code }, body.code);
      return { id };
    });
  }

  private async assertCodeFree(tx: SqlExecutor, workspaceId: string, code: string, exceptId: string | null) {
    const rows = await tx.query(
      `SELECT 1 FROM mfg_work_centers WHERE workspace_id = $1 AND lower(code) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, code, exceptId],
    );
    if (rows.length) throw new ConflictError('MFG_WORK_CENTER_CODE', `Work center code ${code} is already used`);
  }

  async updateWorkCenter(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof workCenterPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.workCenters);
      const rows = await tx.query<{ code: string }>(`SELECT code FROM mfg_work_centers WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Work center', id);
      if (body.code) await this.assertCodeFree(tx, workspaceId, body.code, id);
      if (body.warehouseId) await this.assertWarehouse(tx, workspaceId, body.warehouseId);
      const cols: Record<string, unknown> = {
        code: body.code, name: body.name, kind: body.kind, warehouse_id: body.warehouseId, hours_per_day: body.hoursPerDay,
        cost_per_hour: body.costPerHour, efficiency_pct: body.efficiencyPct, description: body.description, is_active: body.isActive,
      };
      const p = new Params([id]);
      const sets = Object.entries(cols).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${p.add(v)}`);
      if (sets.length) await tx.query(`UPDATE mfg_work_centers SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await mfgAudit(tx, scope, 'mfg_work_center', id, 'updated', body, body.code ?? rows[0].code);
      return { id };
    });
  }

  // ---- bills of materials

  async boms(actor: Actor, workspaceId: string, query: z.infer<typeof bomListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = [`b.workspace_id = $1`];
      if (query.status) where.push(`b.status = ${p.add(query.status)}`);
      if (query.itemId) where.push(`b.item_id = ${p.add(query.itemId)}`);
      if (query.q) where.push(`(i.name ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))} OR b.number ILIKE ${p.add(contains(query.q))} OR b.name ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM mfg_boms b JOIN scm_items i ON i.id = b.item_id WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query<BomHeader & { componentCount: number; operationCount: number }>(
        `SELECT b.id, b.number, b.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName", u.code AS uom,
                b.version, b.name, b.output_qty::float AS "outputQty", b.status, b.is_default AS "isDefault",
                b.notes, b.created_at AS "createdAt", b.updated_at AS "updatedAt",
                (SELECT count(*) FROM mfg_bom_components c WHERE c.bom_id = b.id)::int AS "componentCount",
                (SELECT count(*) FROM mfg_bom_operations o WHERE o.bom_id = b.id)::int AS "operationCount"
           FROM mfg_boms b JOIN scm_items i ON i.id = b.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
          WHERE ${clause}
          ORDER BY i.name, b.version DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const model = await CostModel.load(tx, workspaceId, scope.settings.valuationMethod);
      const full = await loadCostBoms(tx, workspaceId, `b.id = ANY($2::uuid[])`, [items.map((b) => b.id)]);
      const costs = new Map(full.map((b) => [b.id, model.bomCost(b).unitCost]));
      return {
        currency: scope.settings.baseCurrency,
        ...paged(items.map((b) => ({ ...b, unitCost: costs.get(b.id) ?? 0 })), count?.total ?? 0, page),
      };
    });
  }

  async bom(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      return this.loadBom(tx, scope, id);
    });
  }

  private async loadBom(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [head] = await tx.query<BomHeader>(
      `SELECT b.id, b.number, b.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName", u.code AS uom,
              b.version, b.name, b.output_qty::float AS "outputQty", b.status, b.is_default AS "isDefault",
              b.notes, b.created_at AS "createdAt", b.updated_at AS "updatedAt"
         FROM mfg_boms b JOIN scm_items i ON i.id = b.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE b.id = $1 AND b.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!head) throw new NotFoundError('Bill of materials', id);
    const components = await tx.query<{ id: string; lineNo: number; itemId: string; sku: string; name: string; uom: string | null; itemType: string; quantity: number; scrapPct: number; notes: string | null }>(
      `SELECT c.id, c.line_no AS "lineNo", c.item_id AS "itemId", i.sku, i.name, u.code AS uom, i.item_type AS "itemType",
              c.quantity::float AS quantity, c.scrap_pct::float AS "scrapPct", c.notes
         FROM mfg_bom_components c JOIN scm_items i ON i.id = c.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE c.bom_id = $1 ORDER BY c.line_no`,
      [id],
    );
    const operations = await tx.query<{ id: string; seq: number; name: string; workCenterId: string; workCenterCode: string; workCenterName: string; setupMinutes: number; runMinutes: number; costPerHour: number; notes: string | null }>(
      `SELECT o.id, o.seq, o.name, o.work_center_id AS "workCenterId", w.code AS "workCenterCode", w.name AS "workCenterName",
              o.setup_minutes::float AS "setupMinutes", o.run_minutes::float AS "runMinutes", w.cost_per_hour::float AS "costPerHour", o.notes
         FROM mfg_bom_operations o JOIN mfg_work_centers w ON w.id = o.work_center_id
        WHERE o.bom_id = $1 ORDER BY o.seq`,
      [id],
    );
    const model = await CostModel.load(tx, scope.workspaceId, scope.settings.valuationMethod);
    const cost = model.bomCost({ id, itemId: head.itemId, outputQty: head.outputQty, components, operations });
    const versions = await tx.query(
      `SELECT id, number, version, status, is_default AS "isDefault" FROM mfg_boms WHERE item_id = $1 ORDER BY version DESC`,
      [head.itemId],
    );
    const orders = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM mfg_production_orders WHERE bom_id = $1`, [id]);
    return {
      ...head,
      currency: scope.settings.baseCurrency,
      components: components.map((c, i) => ({ ...c, unitCost: cost.lines[i]!.unitCost, extended: money(cost.lines[i]!.extended), rolledUp: cost.lines[i]!.rolledUp })),
      operations: operations.map((o, i) => ({ ...o, minutes: cost.operations[i]!.minutes, cost: money(cost.operations[i]!.cost) })),
      cost: { materialCost: cost.materialCost, operationCost: cost.operationCost, totalCost: cost.totalCost, unitCost: cost.unitCost },
      versions,
      orderCount: orders[0]?.count ?? 0,
    };
  }

  private async validateBom(tx: SqlExecutor, workspaceId: string, productId: string, body: { components?: z.infer<typeof componentBody>[] | undefined; operations?: z.infer<typeof operationBody>[] | undefined }) {
    const ids = [productId, ...(body.components ?? []).map((c) => c.itemId)];
    const items = await tx.query<{ id: string; sku: string; itemType: string }>(
      `SELECT id, sku, item_type AS "itemType" FROM scm_items WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND deleted_at IS NULL`,
      [ids, workspaceId],
    );
    const byId = new Map(items.map((i) => [i.id, i]));
    const product = byId.get(productId);
    if (!product) throw new ValidationError({ itemId: 'Unknown item' });
    if (product.itemType === 'service') throw new ValidationError({ itemId: `${product.sku} is a service and cannot be manufactured` });
    const seen = new Set<string>();
    (body.components ?? []).forEach((c, i) => {
      const item = byId.get(c.itemId);
      if (!item) throw new ValidationError({ [`components.${i}.itemId`]: 'Unknown item' });
      if (item.itemType === 'service') throw new ValidationError({ [`components.${i}.itemId`]: `${item.sku} is a service and has no stock` });
      if (c.itemId === productId) throw new ValidationError({ [`components.${i}.itemId`]: 'A product cannot be a component of itself' });
      if (seen.has(c.itemId)) throw new ValidationError({ [`components.${i}.itemId`]: `${item.sku} is listed twice` });
      seen.add(c.itemId);
    });
    const wcIds = [...new Set((body.operations ?? []).map((o) => o.workCenterId))];
    if (wcIds.length) {
      const wcs = await tx.query<{ id: string }>(`SELECT id FROM mfg_work_centers WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND is_active`, [wcIds, workspaceId]);
      if (wcs.length !== wcIds.length) throw new ValidationError({ operations: 'Every operation needs an active work center' });
    }
  }

  private async writeLines(tx: SqlExecutor, workspaceId: string, bomId: string, body: { components?: z.infer<typeof componentBody>[] | undefined; operations?: z.infer<typeof operationBody>[] | undefined }) {
    if (body.components) {
      await tx.query(`DELETE FROM mfg_bom_components WHERE bom_id = $1`, [bomId]);
      for (const [i, c] of body.components.entries()) {
        await tx.query(
          `INSERT INTO mfg_bom_components (id, bom_id, workspace_id, line_no, item_id, quantity, scrap_pct, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), bomId, workspaceId, i + 1, c.itemId, c.quantity, c.scrapPct, c.notes ?? null],
        );
      }
    }
    if (body.operations) {
      await tx.query(`DELETE FROM mfg_bom_operations WHERE bom_id = $1`, [bomId]);
      for (const [i, o] of body.operations.entries()) {
        await tx.query(
          `INSERT INTO mfg_bom_operations (id, bom_id, workspace_id, seq, name, work_center_id, setup_minutes, run_minutes, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [randomUUID(), bomId, workspaceId, (i + 1) * 10, o.name, o.workCenterId, o.setupMinutes, o.runMinutes, o.notes ?? null],
        );
      }
    }
  }

  async createBom(actor: Actor, workspaceId: string, body: z.infer<typeof bomBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      await this.validateBom(tx, workspaceId, body.itemId, body);
      const id = await this.insertBom(tx, scope, body);
      return this.loadBom(tx, scope, id);
    });
  }

  private async insertBom(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof bomBody>) {
    await tx.query(`SELECT id FROM scm_items WHERE id = $1 FOR UPDATE`, [body.itemId]);
    const [v] = await tx.query<{ next: number }>(`SELECT coalesce(max(version), 0)::int + 1 AS next FROM mfg_boms WHERE item_id = $1`, [body.itemId]);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'mfg_bom', MFG_PREFIXES);
    await tx.query(
      `INSERT INTO mfg_boms (id, organization_id, workspace_id, number, item_id, version, name, output_qty, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, scope.organizationId, scope.workspaceId, number, body.itemId, v?.next ?? 1, body.name ?? null, body.outputQty, body.notes ?? null, scope.userId],
    );
    await this.writeLines(tx, scope.workspaceId, id, body);
    await mfgAudit(tx, scope, 'mfg_bom', id, 'created', { itemId: body.itemId, version: v?.next ?? 1 }, number);
    return id;
  }

  private async lockBom(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; number: string; itemId: string; status: string; isDefault: boolean }>(
      `SELECT id, number, item_id AS "itemId", status, is_default AS "isDefault" FROM mfg_boms WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Bill of materials', id);
    return rows[0];
  }

  async updateBom(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof bomPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const bom = await this.lockBom(tx, workspaceId, id);
      if (bom.status !== 'draft') throw new ConflictError('MFG_BOM_LOCKED', 'Only draft BOMs can be edited; create a new version instead');
      await this.validateBom(tx, workspaceId, bom.itemId, body);
      const p = new Params([id]);
      const sets = Object.entries({ name: body.name, output_qty: body.outputQty, notes: body.notes })
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${p.add(v)}`);
      await tx.query(`UPDATE mfg_boms SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1`, p.values);
      await this.writeLines(tx, workspaceId, id, body);
      await mfgAudit(tx, scope, 'mfg_bom', id, 'updated', {}, bom.number);
      return this.loadBom(tx, scope, id);
    });
  }

  async deleteBom(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const bom = await this.lockBom(tx, workspaceId, id);
      if (bom.status !== 'draft') throw new ConflictError('MFG_BOM_LOCKED', 'Only draft BOMs can be deleted; archive it instead');
      const used = await tx.query(`SELECT 1 FROM mfg_production_orders WHERE bom_id = $1 LIMIT 1`, [id]);
      if (used.length) throw new ConflictError('MFG_BOM_IN_USE', 'Production orders use this BOM');
      await tx.query(`DELETE FROM mfg_boms WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_bom', id, 'deleted', {}, bom.number);
      return { id, deleted: true };
    });
  }

  async activateBom(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof activateBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      await this.activateBomTx(tx, scope, id, body.makeDefault);
      return this.loadBom(tx, scope, id);
    });
  }

  /** Activation inside a caller's transaction (engineering change orders). */
  async activateBomTx(tx: SqlExecutor, scope: SupplyScope, id: string, makeDefault: boolean): Promise<void> {
    const bom = await this.lockBom(tx, scope.workspaceId, id);
    if (bom.status === 'archived') throw new ConflictError('MFG_BOM_ARCHIVED', 'Archived BOMs cannot be reactivated; copy it to a new version');
    const cycle = await tx.query<{ sku: string }>(
      `WITH RECURSIVE reach(item_id) AS (
         SELECT c.item_id FROM mfg_bom_components c WHERE c.bom_id = $1
         UNION
         SELECT c.item_id FROM reach r
           JOIN mfg_boms b ON b.item_id = r.item_id AND b.status = 'active' AND b.id <> $1
           JOIN mfg_bom_components c ON c.bom_id = b.id
       )
       SELECT i.sku FROM reach r JOIN scm_items i ON i.id = r.item_id WHERE r.item_id = $2 LIMIT 1`,
      [id, bom.itemId],
    );
    if (cycle.length) throw new ConflictError('MFG_BOM_CYCLE', 'This BOM would make the product a component of itself through a sub-assembly');
    await tx.query(`UPDATE mfg_boms SET status = 'active', updated_at = now() WHERE id = $1`, [id]);
    const [hasDefault] = await tx.query(`SELECT 1 AS x FROM mfg_boms WHERE item_id = $1 AND is_default AND id <> $2`, [bom.itemId, id]);
    if (makeDefault || !hasDefault) await this.makeDefault(tx, bom.itemId, id);
    await mfgAudit(tx, scope, 'mfg_bom', id, 'activated', { makeDefault }, bom.number);
  }

  /** Archives a superseded version inside a caller's transaction; a no-op unless it is active. */
  async archiveBomTx(tx: SqlExecutor, scope: SupplyScope, id: string): Promise<void> {
    const bom = await this.lockBom(tx, scope.workspaceId, id);
    if (bom.status !== 'active') return;
    await tx.query(`UPDATE mfg_boms SET status = 'archived', is_default = false, updated_at = now() WHERE id = $1`, [id]);
    await mfgAudit(tx, scope, 'mfg_bom', id, 'archived', { superseded: true }, bom.number);
  }

  /** BOM detail inside a caller's transaction. */
  loadBomTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    return this.loadBom(tx, scope, id);
  }

  private async makeDefault(tx: SqlExecutor, itemId: string, id: string) {
    await tx.query(`UPDATE mfg_boms SET is_default = false, updated_at = now() WHERE item_id = $1 AND is_default AND id <> $2`, [itemId, id]);
    await tx.query(`UPDATE mfg_boms SET is_default = true, updated_at = now() WHERE id = $1`, [id]);
  }

  async setDefault(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const bom = await this.lockBom(tx, workspaceId, id);
      if (bom.status !== 'active') throw new ConflictError('MFG_BOM_NOT_ACTIVE', 'Only an active BOM can be the default');
      await this.makeDefault(tx, bom.itemId, id);
      await mfgAudit(tx, scope, 'mfg_bom', id, 'set_default', {}, bom.number);
      return this.loadBom(tx, scope, id);
    });
  }

  async archiveBom(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const bom = await this.lockBom(tx, workspaceId, id);
      if (bom.status !== 'active') throw new ConflictError('MFG_BOM_NOT_ACTIVE', 'Only active BOMs can be archived');
      await tx.query(`UPDATE mfg_boms SET status = 'archived', is_default = false, updated_at = now() WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_bom', id, 'archived', {}, bom.number);
      return this.loadBom(tx, scope, id);
    });
  }

  /** Copies any version into a new draft version of the same product. */
  async copyBom(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const newId = await this.copyBomTx(tx, scope, id);
      return this.loadBom(tx, scope, newId);
    });
  }

  /** New draft version copied from `id`, inside a caller's transaction. */
  async copyBomTx(tx: SqlExecutor, scope: SupplyScope, id: string): Promise<string> {
    const source = await this.loadBom(tx, scope, id);
    return this.insertBom(tx, scope, {
      itemId: source.itemId,
      name: source.name,
      outputQty: source.outputQty,
      notes: source.notes,
      components: source.components.map((c) => ({ itemId: c.itemId, quantity: c.quantity, scrapPct: c.scrapPct, notes: c.notes })),
      operations: source.operations.map((o) => ({ name: o.name, workCenterId: o.workCenterId, setupMinutes: o.setupMinutes, runMinutes: o.runMinutes, notes: o.notes })),
    });
  }

  /** Multi-level explosion of the default BOM for `quantity` units: every level with gross requirements. */
  async explode(actor: Actor, workspaceId: string, id: string, quantity: number) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, M.boms);
      const bom = await this.loadBom(tx, scope, id);
      const model = await CostModel.load(tx, workspaceId, scope.settings.valuationMethod);
      const defaults = new Map((await loadCostBoms(tx, workspaceId, `b.is_default`)).map((b) => [b.itemId, b]));
      const items = new Map(
        (await tx.query<{ id: string; sku: string; name: string; uom: string | null; available: number }>(
          `SELECT i.id, i.sku, i.name, u.code AS uom,
                  coalesce((SELECT sum(s.on_hand - s.reserved) FROM scm_stock_balances s WHERE s.item_id = i.id), 0)::float AS available
             FROM scm_items i LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id WHERE i.workspace_id = $1 AND i.deleted_at IS NULL`,
          [workspaceId],
        )).map((i) => [i.id, i]),
      );
      const rows: { level: number; itemId: string; sku: string; name: string; uom: string | null; quantity: number; unitCost: number; available: number; make: boolean }[] = [];
      const walk = (components: { itemId: string; quantity: number; scrapPct: number }[], factor: number, level: number, path: Set<string>) => {
        for (const c of components) {
          const need = c.quantity * (1 + c.scrapPct / 100) * factor;
          const item = items.get(c.itemId);
          const sub = defaults.get(c.itemId);
          rows.push({
            level, itemId: c.itemId, sku: item?.sku ?? '?', name: item?.name ?? 'Unknown', uom: item?.uom ?? null,
            quantity: Math.round(need * 10000) / 10000, unitCost: model.unitCost(c.itemId), available: item?.available ?? 0, make: Boolean(sub),
          });
          if (sub && !path.has(c.itemId) && level < 10) {
            path.add(c.itemId);
            walk(sub.components, need / sub.outputQty, level + 1, path);
            path.delete(c.itemId);
          }
        }
      };
      walk(bom.components, quantity / bom.outputQty, 1, new Set([bom.itemId]));
      return { currency: scope.settings.baseCurrency, quantity, rows };
    });
  }
}
