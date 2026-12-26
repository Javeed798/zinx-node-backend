import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { json, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const MAX_MATRIX = 300;

export const convertQuery = z.object({
  itemId: z.string().uuid().optional(),
  fromUomId: z.string().uuid(),
  toUomId: z.string().uuid(),
  quantity: z.coerce.number().min(0).max(1e12).default(1),
});
export const variantPatch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  barcode: z.string().trim().max(64).nullable().optional(),
  attributes: z.record(z.string(), z.string().max(120)).optional(),
  isActive: z.boolean().optional(),
});
export const matrixBody = z.object({
  attributes: z
    .array(z.object({ name: z.string().trim().min(1).max(60), values: z.array(z.string().trim().min(1).max(60)).min(1).max(50) }))
    .min(1)
    .max(4),
  skuSeparator: z.string().max(3).default('-'),
  dryRun: z.boolean().default(false),
});

type Edge = { from: string; to: string; factor: number; itemSpecific: boolean };

function skuPart(value: string): string {
  return value.normalize('NFKD').replace(/[^\w]+/g, '').toUpperCase().slice(0, 12) || 'X';
}

/** Units of measure (conversion graph per item) and variant matrices on top of the item catalog. */
export class UnitVariantService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.unitsVariants);
    this.ctx.access.requireAny(scope, [S.unitsVariants, S.items]);
    return scope;
  }

  private canEdit(scope: Awaited<ReturnType<UnitVariantService['scope']>>) {
    return this.ctx.access.can(scope, S.unitsVariants, AccessLevel.UPDATE) || this.ctx.access.can(scope, S.items, AccessLevel.UPDATE);
  }

  /** `factor`: 1 `from` = factor × `to`. Item-specific conversions override workspace-wide ones. */
  private async edges(tx: SqlExecutor, workspaceId: string, itemId: string | null): Promise<Edge[]> {
    const rows = await tx.query<{ from: string; to: string; factor: number; itemSpecific: boolean }>(
      `SELECT from_uom_id AS "from", to_uom_id AS "to", factor::float AS factor, item_id IS NOT NULL AS "itemSpecific"
         FROM scm_uom_conversions WHERE workspace_id = $1 AND (item_id IS NULL OR item_id = $2)
        ORDER BY (item_id IS NOT NULL) DESC`,
      [workspaceId, itemId],
    );
    const seen = new Set<string>();
    const out: Edge[] = [];
    for (const r of rows) {
      for (const e of [r, { from: r.to, to: r.from, factor: 1 / r.factor, itemSpecific: r.itemSpecific }]) {
        const key = `${e.from}>${e.to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
      }
    }
    return out;
  }

  /** Breadth-first search for the shortest conversion path between two units. */
  static path(edges: Edge[], from: string, to: string): { factor: number; via: string[] } | null {
    if (from === to) return { factor: 1, via: [from] };
    const next = new Map<string, Edge[]>();
    for (const e of edges) next.set(e.from, [...(next.get(e.from) ?? []), e]);
    const queue: { at: string; factor: number; via: string[] }[] = [{ at: from, factor: 1, via: [from] }];
    const visited = new Set([from]);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const e of next.get(cur.at) ?? []) {
        if (visited.has(e.to)) continue;
        const step = { at: e.to, factor: cur.factor * e.factor, via: [...cur.via, e.to] };
        if (e.to === to) return { factor: step.factor, via: step.via };
        visited.add(e.to);
        queue.push(step);
      }
    }
    return null;
  }

  async units(actor: Actor, workspaceId: string, itemId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [item] = await tx.query<{ id: string; sku: string; name: string; stockUomId: string | null; purchaseUomId: string | null }>(
        `SELECT id, sku, name, stock_uom_id AS "stockUomId", purchase_uom_id AS "purchaseUomId" FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [itemId, workspaceId],
      );
      if (!item) throw new NotFoundError('Item', itemId);
      const conversions = await tx.query(
        `SELECT c.id, c.item_id AS "itemId", c.from_uom_id AS "fromUomId", f.code AS "fromCode", f.name AS "fromName",
                c.to_uom_id AS "toUomId", t.code AS "toCode", t.name AS "toName", c.factor::float AS factor, c.created_at AS "createdAt"
           FROM scm_uom_conversions c JOIN scm_uoms f ON f.id = c.from_uom_id JOIN scm_uoms t ON t.id = c.to_uom_id
          WHERE c.workspace_id = $1 AND (c.item_id = $2 OR c.item_id IS NULL)
          ORDER BY (c.item_id IS NULL), f.code, t.code`,
        [workspaceId, itemId],
      );
      const uoms = await tx.query<{ id: string; code: string; name: string; dimension: string }>(
        `SELECT id, code, name, dimension FROM scm_uoms WHERE workspace_id = $1 ORDER BY dimension, code`,
        [workspaceId],
      );
      const edges = await this.edges(tx, workspaceId, itemId);
      const reachable = item.stockUomId
        ? uoms.flatMap((u) => {
          const p = UnitVariantService.path(edges, u.id, item.stockUomId!);
          return p && u.id !== item.stockUomId ? [{ uomId: u.id, code: u.code, toStock: Math.round(p.factor * 1e6) / 1e6 }] : [];
        })
        : [];
      return { item, conversions, uoms, reachable, canEdit: this.canEdit(scope) };
    });
  }

  async convert(actor: Actor, workspaceId: string, query: z.infer<typeof convertQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const edges = await this.edges(tx, workspaceId, query.itemId ?? null);
      const p = UnitVariantService.path(edges, query.fromUomId, query.toUomId);
      if (!p) throw new ValidationError({ toUomId: 'No conversion path between these units; add a conversion first' });
      const codes = await tx.query<{ id: string; code: string }>(`SELECT id, code FROM scm_uoms WHERE id = ANY($1::uuid[])`, [p.via]);
      const code = new Map(codes.map((c) => [c.id, c.code]));
      return { quantity: query.quantity, result: qty(query.quantity * p.factor), factor: Math.round(p.factor * 1e8) / 1e8, path: p.via.map((id) => code.get(id) ?? id) };
    });
  }

  async removeConversion(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (!this.canEdit(scope)) this.ctx.access.require(scope, S.unitsVariants, AccessLevel.UPDATE);
      const [row] = await tx.query<{ itemId: string | null; fromUomId: string; toUomId: string }>(
        `SELECT item_id AS "itemId", from_uom_id AS "fromUomId", to_uom_id AS "toUomId" FROM scm_uom_conversions WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!row) throw new NotFoundError('Unit conversion', id);
      const [used] = await tx.query<{ ref: string }>(
        `SELECT po.number AS ref FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id
          WHERE po.workspace_id = $1 AND po.status NOT IN ('closed','cancelled','received','rejected') AND ($2::uuid IS NULL OR l.item_id = $2)
            AND l.uom_id IN ($3, $4) AND l.conversion_factor <> 1 LIMIT 1`,
        [workspaceId, row.itemId, row.fromUomId, row.toUomId],
      );
      if (used) throw new ConflictError('UOM_IN_USE', `Open purchase order ${used.ref} still orders in this unit`);
      await tx.query(`DELETE FROM scm_uom_conversions WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'uom_conversion', id, 'deleted', row);
      return { ok: true };
    });
  }

  async variants(actor: Actor, workspaceId: string, itemId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [item] = await tx.query(`SELECT id, sku, name FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [itemId, workspaceId]);
      if (!item) throw new NotFoundError('Item', itemId);
      const items = await tx.query<{ attributes: Record<string, string> }>(
        `SELECT v.id, v.sku, v.name, v.attributes, v.barcode, v.is_active AS "isActive", v.created_at AS "createdAt",
                coalesce(sum(b.on_hand), 0)::float AS "onHand", coalesce(sum(b.reserved), 0)::float AS reserved
           FROM scm_item_variants v LEFT JOIN scm_stock_balances b ON b.variant_id = v.id
          WHERE v.item_id = $1 AND v.workspace_id = $2
          GROUP BY v.id ORDER BY v.sku`,
        [itemId, workspaceId],
      );
      const axes = new Map<string, Set<string>>();
      for (const v of items) for (const [k, val] of Object.entries(v.attributes ?? {})) axes.set(k, (axes.get(k) ?? new Set()).add(val));
      return {
        item, items, canEdit: this.canEdit(scope),
        axes: [...axes.entries()].map(([name, values]) => ({ name, values: [...values].sort() })),
      };
    });
  }

  async updateVariant(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof variantPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (!this.canEdit(scope)) this.ctx.access.require(scope, S.unitsVariants, AccessLevel.UPDATE);
      const [v] = await tx.query<{ sku: string }>(`SELECT sku FROM scm_item_variants WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      if (!v) throw new NotFoundError('Variant', id);
      if (body.isActive === false) {
        const [stock] = await tx.query<{ n: number }>(`SELECT coalesce(sum(on_hand + reserved + in_transit), 0)::float AS n FROM scm_stock_balances WHERE variant_id = $1`, [id]);
        if ((stock?.n ?? 0) > 0) throw new ConflictError('VARIANT_HAS_STOCK', `${v.sku} still has stock; move or adjust it before deactivating`);
      }
      const cols: Record<string, unknown> = { name: body.name, barcode: body.barcode, attributes: body.attributes ? json(body.attributes) : undefined, is_active: body.isActive };
      const entries = Object.entries(cols).filter(([, val]) => val !== undefined);
      if (entries.length) {
        await tx.query(`UPDATE scm_item_variants SET ${entries.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...entries.map(([, val]) => val)]);
      }
      await auditOf(tx, scope, 'item_variant', id, 'updated', body, v.sku);
      return { id };
    });
  }

  /** Generates every attribute combination as a variant, skipping combinations and SKUs that already exist. */
  async generateMatrix(actor: Actor, workspaceId: string, itemId: string, body: z.infer<typeof matrixBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (!this.canEdit(scope)) this.ctx.access.require(scope, S.unitsVariants, AccessLevel.UPDATE);
      const [item] = await tx.query<{ sku: string; name: string; trackSerial: boolean }>(
        `SELECT sku, name, track_serial AS "trackSerial" FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [itemId, workspaceId],
      );
      if (!item) throw new NotFoundError('Item', itemId);
      const names = body.attributes.map((a) => a.name.toLowerCase());
      if (new Set(names).size !== names.length) throw new ValidationError({ attributes: 'Each attribute can appear only once' });
      let combos: Record<string, string>[] = [{}];
      for (const a of body.attributes) {
        const values = [...new Set(a.values)];
        combos = combos.flatMap((c) => values.map((v) => ({ ...c, [a.name]: v })));
        if (combos.length > MAX_MATRIX) throw new ValidationError({ attributes: `That makes more than ${MAX_MATRIX} variants; split the matrix` });
      }
      const existing = await tx.query<{ sku: string; attributes: Record<string, string> }>(
        `SELECT sku, attributes FROM scm_item_variants WHERE item_id = $1`,
        [itemId],
      );
      const keyOf = (a: Record<string, string>) => JSON.stringify(Object.keys(a).sort().map((k) => [k.toLowerCase(), String(a[k]).toLowerCase()]));
      const existingKeys = new Set(existing.map((e) => keyOf(e.attributes ?? {})));
      const plan = combos.map((attrs) => ({
        attributes: attrs,
        sku: [item.sku, ...body.attributes.map((a) => skuPart(attrs[a.name]!))].join(body.skuSeparator),
        name: `${item.name} – ${body.attributes.map((a) => attrs[a.name]).join(' / ')}`,
      }));
      const skus = plan.map((p) => p.sku.toLowerCase());
      const taken = new Set(
        (await tx.query<{ sku: string }>(
          `SELECT lower(sku) AS sku FROM scm_item_variants WHERE workspace_id = $1 AND lower(sku) = ANY($2::text[])
           UNION SELECT lower(sku) FROM scm_items WHERE workspace_id = $1 AND deleted_at IS NULL AND lower(sku) = ANY($2::text[])`,
          [workspaceId, skus],
        )).map((r) => r.sku),
      );
      const created: { sku: string; name: string; attributes: Record<string, string> }[] = [];
      const skipped: { sku: string; reason: string }[] = [];
      for (const p of plan) {
        if (existingKeys.has(keyOf(p.attributes))) skipped.push({ sku: p.sku, reason: 'Combination already exists' });
        else if (taken.has(p.sku.toLowerCase())) skipped.push({ sku: p.sku, reason: 'SKU already used' });
        else {
          created.push(p);
          taken.add(p.sku.toLowerCase());
        }
      }
      if (!body.dryRun) {
        for (const p of created) {
          await tx.query(
            `INSERT INTO scm_item_variants (id, workspace_id, item_id, sku, name, attributes, is_active) VALUES ($1,$2,$3,$4,$5,$6,true)`,
            [randomUUID(), workspaceId, itemId, p.sku, p.name.slice(0, 200), json(p.attributes)],
          );
        }
        await auditOf(tx, scope, 'item', itemId, 'variant_matrix', { created: created.length, skipped: skipped.length }, item.sku);
      }
      return { dryRun: body.dryRun, created, skipped };
    });
  }
}
