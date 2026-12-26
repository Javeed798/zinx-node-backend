import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';
import { allocateFefo } from '../fefo.js';
import { ensureBatch, type Movement } from '../ledger.js';
import { scopePostContext } from './stock.service.js';

const S = SUPPLY_SLUGS;

const componentLine = z.object({ itemId: z.string().uuid(), quantity: z.number().positive().max(1e6) });
export const kitBody = z.object({
  itemId: z.string().uuid(),
  name: z.string().trim().max(200).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  components: z.array(componentLine).min(1).max(100),
});
export const kitPatch = z.object({
  name: z.string().trim().max(200).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
  components: z.array(componentLine).min(1).max(100).optional(),
});
export const kitQuery = z.object({
  q: z.string().trim().max(200).optional(),
  active: z.enum(['true', 'false']).optional(),
  warehouseId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const buildBody = z.object({
  kitId: z.string().uuid(),
  kind: z.enum(['assemble', 'disassemble']),
  warehouseId: z.string().uuid(),
  locationId: z.string().uuid().nullable().optional(),
  quantity: z.number().positive().max(1e6),
  reason: z.string().trim().max(500).nullable().optional(),
});
export const buildQuery = z.object({
  kitId: z.string().uuid().optional(),
  kind: z.enum(['assemble', 'disassemble']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

type KitItem = { id: string; sku: string; name: string; itemType: string; trackSerial: boolean; trackBatch: boolean; shelfLifeDays: number | null; averageCost: number; standardCost: number };

/**
 * Kits (bundles) assembled from stocked components without a production order. Assembling
 * consumes components FEFO and receives the kit at the components' combined cost; disassembling
 * reverses it, spreading the kit's cost over components by their standard (or average) cost.
 */
export class KitService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.kits);
    this.ctx.access.requireAny(scope, [S.kits, S.items]);
    return scope;
  }

  private async items(tx: SqlExecutor, workspaceId: string, ids: string[]): Promise<Map<string, KitItem>> {
    const rows = await tx.query<KitItem>(
      `SELECT id, sku, name, item_type AS "itemType", track_serial AS "trackSerial", track_batch AS "trackBatch", shelf_life_days AS "shelfLifeDays",
              average_cost::float AS "averageCost", standard_cost::float AS "standardCost"
         FROM scm_items WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [workspaceId, ids],
    );
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async validate(tx: SqlExecutor, workspaceId: string, kitItemId: string, components: z.infer<typeof componentLine>[]) {
    const ids = components.map((c) => c.itemId);
    if (new Set(ids).size !== ids.length) throw new ValidationError({ components: 'List each component once' });
    if (ids.includes(kitItemId)) throw new ValidationError({ components: 'A kit cannot contain itself' });
    const items = await this.items(tx, workspaceId, [kitItemId, ...ids]);
    const kit = items.get(kitItemId);
    if (!kit) throw new ValidationError({ itemId: 'Unknown item' });
    if (kit.itemType === 'service') throw new ValidationError({ itemId: 'Services cannot be kitted' });
    if (kit.trackSerial) throw new ValidationError({ itemId: 'Serial-tracked items cannot be kits; use a production order instead' });
    for (const [i, c] of components.entries()) {
      const item = items.get(c.itemId);
      if (!item) throw new ValidationError({ [`components.${i}.itemId`]: 'Unknown item' });
      if (item.itemType === 'service') throw new ValidationError({ [`components.${i}.itemId`]: `${item.sku} is a service` });
      if (item.trackSerial) throw new ValidationError({ [`components.${i}.itemId`]: `${item.sku} is serial-tracked; kit it through a production order` });
    }
    const nested = await tx.query<{ sku: string }>(
      `SELECT i.sku FROM scm_kits k JOIN scm_kit_components c ON c.kit_id = k.id JOIN scm_items i ON i.id = k.item_id
        WHERE k.item_id = ANY($1::uuid[]) AND c.item_id = $2 LIMIT 1`,
      [ids, kitItemId],
    );
    if (nested[0]) throw new ValidationError({ components: `${nested[0].sku} already contains this kit` });
    return kit;
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof kitQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['k.workspace_id = $1'];
      if (query.active) where.push(`k.is_active = ${query.active === 'true'}`);
      if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))} OR k.name ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM scm_kits k JOIN scm_items i ON i.id = k.item_id WHERE ${clause}`, p.values);
      const wh = p.add(query.warehouseId ?? null);
      const items = await tx.query(
        `SELECT k.id, k.item_id AS "itemId", i.sku, i.name AS "itemName", k.name, k.is_active AS "isActive", k.updated_at AS "updatedAt",
                (SELECT count(*)::int FROM scm_kit_components c WHERE c.kit_id = k.id) AS components,
                coalesce((SELECT sum(b.on_hand) FROM scm_stock_balances b WHERE b.item_id = k.item_id AND (${wh}::uuid IS NULL OR b.warehouse_id = ${wh})), 0)::float AS "onHand",
                (SELECT floor(min(coalesce(f.free, 0) / c.quantity))::float FROM scm_kit_components c
                   LEFT JOIN LATERAL (SELECT sum(b.on_hand - b.reserved) AS free FROM scm_stock_balances b
                                       WHERE b.item_id = c.item_id AND (${wh}::uuid IS NULL OR b.warehouse_id = ${wh})) f ON true
                  WHERE c.kit_id = k.id) AS buildable,
                ${this.ctx.access.canSeeCost(scope) ? `(SELECT sum(c.quantity * greatest(ci.average_cost, ci.standard_cost))::float FROM scm_kit_components c JOIN scm_items ci ON ci.id = c.item_id WHERE c.kit_id = k.id)` : 'NULL::float'} AS "componentCost"
           FROM scm_kits k JOIN scm_items i ON i.id = k.item_id
          WHERE ${clause} ORDER BY i.sku LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { ...paged(items, count?.total ?? 0, page), currency: scope.settings.baseCurrency };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      return this.load(tx, scope, id);
    });
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [kit] = await tx.query(
      `SELECT k.id, k.item_id AS "itemId", i.sku, i.name AS "itemName", k.name, k.notes, k.is_active AS "isActive", k.created_at AS "createdAt", k.updated_at AS "updatedAt"
         FROM scm_kits k JOIN scm_items i ON i.id = k.item_id WHERE k.id = $1 AND k.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!kit) throw new NotFoundError('Kit', id);
    const cost = this.ctx.access.canSeeCost(scope);
    const components = await tx.query(
      `SELECT c.id, c.seq, c.item_id AS "itemId", i.sku, i.name, c.quantity::float AS quantity, u.code AS uom, i.track_batch AS "trackBatch",
              ${cost ? 'greatest(i.average_cost, i.standard_cost)::float' : 'NULL::float'} AS "unitCost",
              coalesce((SELECT sum(b.on_hand - b.reserved) FROM scm_stock_balances b WHERE b.item_id = c.item_id), 0)::float AS free
         FROM scm_kit_components c JOIN scm_items i ON i.id = c.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE c.kit_id = $1 ORDER BY c.seq`,
      [id],
    );
    const availability = await tx.query(
      `SELECT w.id AS "warehouseId", w.code, w.name,
              floor(min(coalesce(f.free, 0) / c.quantity))::float AS buildable,
              coalesce((SELECT sum(b.on_hand) FROM scm_stock_balances b WHERE b.item_id = $2 AND b.warehouse_id = w.id), 0)::float AS "kitsOnHand"
         FROM scm_warehouses w CROSS JOIN scm_kit_components c
         LEFT JOIN LATERAL (SELECT sum(b.on_hand - b.reserved) AS free FROM scm_stock_balances b WHERE b.item_id = c.item_id AND b.warehouse_id = w.id) f ON true
        WHERE w.workspace_id = $3 AND w.deleted_at IS NULL AND w.status <> 'inactive' AND c.kit_id = $1
        GROUP BY w.id, w.code, w.name ORDER BY w.code`,
      [id, (kit as { itemId: string }).itemId, scope.workspaceId],
    );
    return { ...kit, currency: scope.settings.baseCurrency, components, availability };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof kitBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.kits, AccessLevel.WRITE);
      const kitItem = await this.validate(tx, workspaceId, body.itemId, body.components);
      const [dup] = await tx.query(`SELECT 1 AS x FROM scm_kits WHERE item_id = $1`, [body.itemId]);
      if (dup) throw new ConflictError('KIT_EXISTS', `${kitItem.sku} already has a kit definition`);
      const [bom] = await tx.query<{ number: string }>(`SELECT number FROM mfg_boms WHERE item_id = $1 AND status = 'active' LIMIT 1`, [body.itemId]);
      if (bom) throw new ConflictError('KIT_HAS_BOM', `${kitItem.sku} is manufactured with ${bom.number}; build it through a production order`);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_kits (id, organization_id, workspace_id, item_id, name, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, scope.organizationId, workspaceId, body.itemId, body.name ?? null, body.notes ?? null, scope.userId],
      );
      await this.writeComponents(tx, id, body.components);
      await auditOf(tx, scope, 'kit', id, 'created', { components: body.components.length }, kitItem.sku);
      return this.load(tx, scope, id);
    });
  }

  private async writeComponents(tx: SqlExecutor, kitId: string, components: z.infer<typeof componentLine>[]) {
    await tx.query(`DELETE FROM scm_kit_components WHERE kit_id = $1`, [kitId]);
    for (const [i, c] of components.entries()) {
      await tx.query(`INSERT INTO scm_kit_components (id, kit_id, seq, item_id, quantity) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), kitId, i + 1, c.itemId, c.quantity]);
    }
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof kitPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.kits, AccessLevel.UPDATE);
      const [kit] = await tx.query<{ itemId: string; sku: string }>(
        `SELECT k.item_id AS "itemId", i.sku FROM scm_kits k JOIN scm_items i ON i.id = k.item_id WHERE k.id = $1 AND k.workspace_id = $2 FOR UPDATE OF k`,
        [id, workspaceId],
      );
      if (!kit) throw new NotFoundError('Kit', id);
      if (body.components) {
        await this.validate(tx, workspaceId, kit.itemId, body.components);
        await this.writeComponents(tx, id, body.components);
      }
      const cols: Record<string, unknown> = { name: body.name, notes: body.notes, is_active: body.isActive };
      const entries = Object.entries(cols).filter(([, v]) => v !== undefined);
      await tx.query(
        `UPDATE scm_kits SET ${[...entries.map(([k], i) => `${k} = $${i + 2}`), 'updated_at = now()'].join(', ')} WHERE id = $1`,
        [id, ...entries.map(([, v]) => v)],
      );
      await auditOf(tx, scope, 'kit', id, 'updated', { ...body, components: body.components?.length }, kit.sku);
      return this.load(tx, scope, id);
    });
  }

  async builds(actor: Actor, workspaceId: string, query: z.infer<typeof buildQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['b.workspace_id = $1'];
      if (query.kitId) where.push(`b.kit_id = ${p.add(query.kitId)}`);
      if (query.kind) where.push(`b.kind = ${p.add(query.kind)}`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM scm_kit_builds b WHERE ${clause}`, p.values);
      const cost = this.ctx.access.canSeeCost(scope);
      const items = await tx.query(
        `SELECT b.id, b.number, b.kind, b.kit_id AS "kitId", i.sku, i.name AS "itemName", w.code AS "warehouseCode", l.full_code AS "locationCode",
                b.quantity::float AS quantity, ${cost ? 'b.unit_cost::float' : 'NULL::float'} AS "unitCost", ${cost ? 'b.total_value::float' : 'NULL::float'} AS "totalValue",
                b.reason, b.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
           FROM scm_kit_builds b JOIN scm_items i ON i.id = b.item_id JOIN scm_warehouses w ON w.id = b.warehouse_id
           LEFT JOIN scm_locations l ON l.id = b.location_id LEFT JOIN core_users u ON u.id = b.created_by
          WHERE ${clause} ORDER BY b.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { ...paged(items, count?.total ?? 0, page), currency: scope.settings.baseCurrency };
    });
  }

  /** Assembles or breaks down kits; every unit moved is posted to the stock ledger in one transaction. */
  async build(actor: Actor, workspaceId: string, body: z.infer<typeof buildBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.kits, AccessLevel.UPDATE, 'Assembling or breaking down kits needs kit update access');
      const [kit] = await tx.query<{ itemId: string; isActive: boolean }>(
        `SELECT item_id AS "itemId", is_active AS "isActive" FROM scm_kits WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [body.kitId, workspaceId],
      );
      if (!kit) throw new NotFoundError('Kit', body.kitId);
      if (!kit.isActive && body.kind === 'assemble') throw new ConflictError('KIT_INACTIVE', 'This kit is inactive');
      const [wh] = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status <> 'inactive'`, [body.warehouseId, workspaceId]);
      if (!wh) throw new ValidationError({ warehouseId: 'Unknown or inactive warehouse' });
      if (body.locationId) {
        const [loc] = await tx.query(`SELECT 1 AS x FROM scm_locations WHERE id = $1 AND warehouse_id = $2 AND deleted_at IS NULL AND is_active`, [body.locationId, body.warehouseId]);
        if (!loc) throw new ValidationError({ locationId: 'Choose an active location in this warehouse' });
      }
      const components = await tx.query<{ itemId: string; quantity: number }>(
        `SELECT item_id AS "itemId", quantity::float AS quantity FROM scm_kit_components WHERE kit_id = $1 ORDER BY seq`,
        [body.kitId],
      );
      if (!components.length) throw new ConflictError('KIT_EMPTY', 'This kit has no components');
      const items = await this.items(tx, workspaceId, [kit.itemId, ...components.map((c) => c.itemId)]);
      const kitItem = items.get(kit.itemId)!;
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'kit_build', scope.settings.prefixes);
      const ctx = scopePostContext(scope);
      const base = { warehouseId: body.warehouseId, bucket: 'on_hand' as const, reasonCode: 'kitting' as const, sourceType: 'kit_build', sourceId: id, sourceRef: number };
      const madeOn = new Date().toISOString().slice(0, 10);
      const inboundBatch = async (item: KitItem) => (item.trackBatch
        ? ensureBatch(tx, workspaceId, item.id, number, {
          manufacturedOn: madeOn,
          expiryDate: item.shelfLifeDays ? new Date(Date.now() + item.shelfLifeDays * 86_400_000).toISOString().slice(0, 10) : null,
          sourceRef: number,
        })
        : null);
      const lines: { itemId: string; quantity: number; value: number }[] = [];
      let kitValue = 0;

      if (body.kind === 'assemble') {
        const out: Movement[] = [];
        for (const c of components) {
          const item = items.get(c.itemId)!;
          const need = qty(c.quantity * body.quantity);
          for (const pick of await allocateFefo(tx, { itemId: c.itemId, warehouseId: body.warehouseId, locationId: body.locationId, quantity: need, sku: item.sku })) {
            out.push({ ...base, itemId: c.itemId, locationId: pick.locationId, batchId: pick.batchId, quantity: -pick.quantity, movementType: 'kit_assembly', reason: `Consumed into ${kitItem.sku} on ${number}` });
          }
        }
        const posted = await this.ctx.ledger.post(tx, ctx, out);
        for (const pl of posted) {
          const value = Math.abs(pl.totalValue);
          kitValue += value;
          const line = lines.find((l) => l.itemId === pl.itemId);
          if (line) { line.quantity = qty(line.quantity - pl.quantity); line.value = money(line.value + value); } else lines.push({ itemId: pl.itemId, quantity: qty(-pl.quantity), value: money(value) });
        }
        const unitCost = Math.round((kitValue / body.quantity) * 10000) / 10000;
        await this.ctx.ledger.post(tx, ctx, [{
          ...base, itemId: kit.itemId, locationId: body.locationId ?? null, batchId: await inboundBatch(kitItem), quantity: qty(body.quantity), unitCost,
          movementType: 'kit_assembly', reason: `Assembled on ${number}${body.reason ? `: ${body.reason}` : ''}`,
        }]);
      } else {
        const picks = await allocateFefo(tx, { itemId: kit.itemId, warehouseId: body.warehouseId, locationId: body.locationId, quantity: body.quantity, sku: kitItem.sku });
        const posted = await this.ctx.ledger.post(tx, ctx, picks.map((pick) => ({
          ...base, itemId: kit.itemId, locationId: pick.locationId, batchId: pick.batchId, quantity: -pick.quantity, movementType: 'kit_disassembly' as const,
          reason: `Broken down on ${number}${body.reason ? `: ${body.reason}` : ''}`,
        })));
        kitValue = posted.reduce((s, pl) => s + Math.abs(pl.totalValue), 0);
        const weights = components.map((c) => {
          const item = items.get(c.itemId)!;
          return c.quantity * (item.standardCost || item.averageCost || 1);
        });
        const totalWeight = weights.reduce((s, w) => s + w, 0) || 1;
        const inbound: Movement[] = [];
        for (const [i, c] of components.entries()) {
          const item = items.get(c.itemId)!;
          const quantity = qty(c.quantity * body.quantity);
          const value = (kitValue * (weights[i] ?? 0)) / totalWeight;
          lines.push({ itemId: c.itemId, quantity, value: money(value) });
          inbound.push({
            ...base, itemId: c.itemId, locationId: body.locationId ?? null, batchId: await inboundBatch(item), quantity,
            unitCost: quantity > 0 ? Math.round((value / quantity) * 10000) / 10000 : 0, movementType: 'kit_disassembly', reason: `Recovered from ${kitItem.sku} on ${number}`,
          });
        }
        await this.ctx.ledger.post(tx, ctx, inbound);
      }

      await tx.query(
        `INSERT INTO scm_kit_builds (id, organization_id, workspace_id, number, kit_id, item_id, kind, warehouse_id, location_id, quantity, unit_cost, total_value, reason, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, scope.organizationId, workspaceId, number, body.kitId, kit.itemId, body.kind, body.warehouseId, body.locationId ?? null, body.quantity,
          Math.round((kitValue / body.quantity) * 10000) / 10000, money(kitValue), body.reason ?? null, scope.userId],
      );
      for (const l of lines) {
        await tx.query(
          `INSERT INTO scm_kit_build_lines (id, build_id, item_id, quantity, unit_cost, total_value) VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), id, l.itemId, l.quantity, l.quantity > 0 ? Math.round((l.value / l.quantity) * 10000) / 10000 : 0, l.value],
        );
      }
      await auditOf(tx, scope, 'kit_build', id, body.kind === 'assemble' ? 'assembled' : 'disassembled', { kitId: body.kitId, quantity: body.quantity, value: money(kitValue) }, number);
      return { id, number, kind: body.kind, quantity: body.quantity, totalValue: this.ctx.access.canSeeCost(scope) ? money(kitValue) : null };
    });
  }
}
