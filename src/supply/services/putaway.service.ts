import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';
import type { WarehouseService } from './warehouse.service.js';

const S = SUPPLY_SLUGS;

export const STRATEGIES = ['fixed', 'consolidate', 'empty_bin', 'any'] as const;

export const putawayRuleBody = z.object({
  warehouseId: z.string().uuid(),
  name: z.string().trim().min(2).max(120),
  priority: z.number().int().min(1).max(10_000).default(100),
  itemId: z.string().uuid().nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  targetLocationId: z.string().uuid(),
  strategy: z.enum(STRATEGIES).default('consolidate'),
  isActive: z.boolean().default(true),
});
export const putawayRulePatch = putawayRuleBody.omit({ warehouseId: true }).partial();
export const putawayRuleQuery = z.object({ warehouseId: z.string().uuid().optional() });
export const suggestQuery = z.object({
  warehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  quantity: z.coerce.number().positive().max(1e9).default(1),
});
export const utilizationQuery = z.object({ warehouseId: z.string().uuid(), kind: z.string().trim().max(20).optional() });

type Candidate = {
  locationId: string;
  code: string;
  kind: string;
  capacity: number | null;
  occupied: number;
  free: number | null;
  holdsItem: boolean;
  reason: string;
  ruleId: string | null;
  fits: boolean;
};

/** Rules-driven putaway: which bin incoming stock should go to, respecting bin capacity. */
export class PutawayService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly warehouses: WarehouseService,
  ) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.putawayRules);
    this.ctx.access.requireAny(scope, [S.putawayRules, S.warehouses, S.receiving]);
    return scope;
  }

  async rules(actor: Actor, workspaceId: string, query: z.infer<typeof putawayRuleQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const items = await tx.query(
        `SELECT r.id, r.warehouse_id AS "warehouseId", w.code AS "warehouseCode", r.priority, r.name, r.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
                r.category_id AS "categoryId", c.name AS "categoryName", r.target_location_id AS "targetLocationId", l.full_code AS "targetCode",
                l.kind AS "targetKind", r.strategy, r.is_active AS "isActive", r.updated_at AS "updatedAt"
           FROM scm_putaway_rules r JOIN scm_warehouses w ON w.id = r.warehouse_id JOIN scm_locations l ON l.id = r.target_location_id
           LEFT JOIN scm_items i ON i.id = r.item_id LEFT JOIN scm_categories c ON c.id = r.category_id
          WHERE r.workspace_id = $1 AND ($2::uuid IS NULL OR r.warehouse_id = $2)
          ORDER BY w.code, r.priority, r.name`,
        [workspaceId, query.warehouseId ?? null],
      );
      return { items };
    });
  }

  private async validate(tx: SqlExecutor, workspaceId: string, warehouseId: string, body: Partial<z.infer<typeof putawayRuleBody>>) {
    if (body.targetLocationId) {
      const [loc] = await tx.query(
        `SELECT 1 AS x FROM scm_locations WHERE id = $1 AND warehouse_id = $2 AND workspace_id = $3 AND deleted_at IS NULL`,
        [body.targetLocationId, warehouseId, workspaceId],
      );
      if (!loc) throw new ValidationError({ targetLocationId: 'Choose a location in this warehouse' });
    }
    if (body.itemId) {
      const [item] = await tx.query(`SELECT 1 AS x FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.itemId, workspaceId]);
      if (!item) throw new ValidationError({ itemId: 'Unknown item' });
    }
    if (body.categoryId) {
      const [cat] = await tx.query(`SELECT 1 AS x FROM scm_categories WHERE id = $1 AND workspace_id = $2`, [body.categoryId, workspaceId]);
      if (!cat) throw new ValidationError({ categoryId: 'Unknown category' });
    }
    if (body.itemId && body.categoryId) throw new ValidationError({ categoryId: 'A rule targets either one item or one category' });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof putawayRuleBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.putawayRules, AccessLevel.WRITE);
      const [wh] = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.warehouseId, workspaceId]);
      if (!wh) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
      await this.validate(tx, workspaceId, body.warehouseId, body);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_putaway_rules (id, workspace_id, warehouse_id, priority, name, item_id, category_id, target_location_id, strategy, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, workspaceId, body.warehouseId, body.priority, body.name, body.itemId ?? null, body.categoryId ?? null, body.targetLocationId, body.strategy, body.isActive, scope.userId],
      );
      await auditOf(tx, scope, 'putaway_rule', id, 'created', body, body.name);
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof putawayRulePatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.putawayRules, AccessLevel.UPDATE);
      const [rule] = await tx.query<{ warehouseId: string; itemId: string | null; categoryId: string | null }>(
        `SELECT warehouse_id AS "warehouseId", item_id AS "itemId", category_id AS "categoryId" FROM scm_putaway_rules WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!rule) throw new NotFoundError('Putaway rule', id);
      const merged = {
        ...body,
        itemId: body.itemId !== undefined ? body.itemId : body.categoryId ? null : rule.itemId,
        categoryId: body.categoryId !== undefined ? body.categoryId : body.itemId ? null : rule.categoryId,
      };
      await this.validate(tx, workspaceId, rule.warehouseId, merged);
      const cols: Record<string, unknown> = {
        name: body.name, priority: body.priority, item_id: merged.itemId, category_id: merged.categoryId,
        target_location_id: body.targetLocationId, strategy: body.strategy, is_active: body.isActive,
      };
      const entries = Object.entries(cols).filter(([, v]) => v !== undefined);
      await tx.query(
        `UPDATE scm_putaway_rules SET ${entries.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
        [id, ...entries.map(([, v]) => v)],
      );
      await auditOf(tx, scope, 'putaway_rule', id, 'updated', body);
      return { id };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.putawayRules, AccessLevel.DELETE);
      const rows = await tx.query<{ name: string }>(`DELETE FROM scm_putaway_rules WHERE id = $1 AND workspace_id = $2 RETURNING name`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Putaway rule', id);
      await auditOf(tx, scope, 'putaway_rule', id, 'deleted', {}, rows[0].name);
      return { ok: true };
    });
  }

  /** Occupancy per bin: everything physically there (on hand, quarantined and damaged). */
  private occupancySql = `
    SELECT l.id, l.full_code AS code, l.kind, l.capacity::float AS capacity, l.parent_id AS "parentId", l.is_pickable AS "isPickable",
           coalesce(sum(b.on_hand + b.quarantined + b.damaged), 0)::float AS occupied,
           count(DISTINCT b.item_id) FILTER (WHERE b.on_hand + b.quarantined + b.damaged > 0)::int AS skus,
           bool_or(b.item_id = $2 AND b.on_hand > 0) AS "holdsItem"
      FROM scm_locations l LEFT JOIN scm_stock_balances b ON b.location_id = l.id
     WHERE l.warehouse_id = $1 AND l.is_active AND l.deleted_at IS NULL
     GROUP BY l.id`;

  /** Ranked bins for an incoming quantity, applying rules in priority order then the default heuristics. */
  async suggest(actor: Actor, workspaceId: string, query: z.infer<typeof suggestQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      return this.suggestTx(tx, workspaceId, query.warehouseId, query.itemId, query.quantity);
    });
  }

  async suggestTx(tx: SqlExecutor, workspaceId: string, warehouseId: string, itemId: string, quantity: number) {
    const [item] = await tx.query<{ sku: string; categoryId: string | null; subcategoryId: string | null }>(
      `SELECT sku, category_id AS "categoryId", subcategory_id AS "subcategoryId" FROM scm_items WHERE id = $1 AND workspace_id = $2`,
      [itemId, workspaceId],
    );
    if (!item) throw new ValidationError({ itemId: 'Unknown item' });
    const bins = await tx.query<{ id: string; code: string; kind: string; capacity: number | null; parentId: string | null; isPickable: boolean; occupied: number; holdsItem: boolean | null }>(
      this.occupancySql, [warehouseId, itemId],
    );
    const byId = new Map(bins.map((b) => [b.id, b]));
    const children = new Map<string, string[]>();
    for (const b of bins) if (b.parentId) children.set(b.parentId, [...(children.get(b.parentId) ?? []), b.id]);
    const under = (root: string): string[] => {
      const out: string[] = [];
      const stack = [root];
      while (stack.length) {
        const id = stack.pop()!;
        out.push(id);
        stack.push(...(children.get(id) ?? []));
      }
      return out;
    };
    const candidate = (id: string, reason: string, ruleId: string | null): Candidate | null => {
      const b = byId.get(id);
      if (!b) return null;
      const free = b.capacity === null ? null : qty(b.capacity - b.occupied);
      return {
        locationId: b.id, code: b.code, kind: b.kind, capacity: b.capacity, occupied: qty(b.occupied), free, holdsItem: !!b.holdsItem,
        reason, ruleId, fits: free === null || free >= quantity,
      };
    };
    const storable = (id: string) => {
      const b = byId.get(id);
      return !!b && b.isPickable && !['zone', 'aisle', 'rack', 'quarantine', 'dispatch'].includes(b.kind);
    };

    const rules = await tx.query<{ id: string; name: string; strategy: (typeof STRATEGIES)[number]; targetLocationId: string }>(
      `SELECT id, name, strategy, target_location_id AS "targetLocationId" FROM scm_putaway_rules
        WHERE warehouse_id = $1 AND is_active AND (item_id = $2 OR category_id = ANY($3::uuid[]) OR (item_id IS NULL AND category_id IS NULL))
        ORDER BY (item_id IS NOT NULL) DESC, (category_id IS NOT NULL) DESC, priority, name`,
      [warehouseId, itemId, [item.categoryId, item.subcategoryId].filter(Boolean)],
    );
    const out: Candidate[] = [];
    const seen = new Set<string>();
    const push = (c: Candidate | null) => {
      if (!c || seen.has(c.locationId)) return;
      seen.add(c.locationId);
      out.push(c);
    };
    for (const rule of rules) {
      const scopeIds = under(rule.targetLocationId);
      const label = `Rule “${rule.name}”`;
      if (rule.strategy === 'fixed') {
        push(candidate(rule.targetLocationId, `${label}: fixed bin`, rule.id));
        continue;
      }
      const pool = scopeIds.filter((id) => (scopeIds.length === 1 ? true : storable(id)));
      const ranked = pool
        .map((id) => byId.get(id)!)
        .filter((b) => {
          if (rule.strategy === 'consolidate') return b.holdsItem;
          if (rule.strategy === 'empty_bin') return b.occupied <= 0;
          return true;
        })
        .sort((a, b) => {
          const fa = a.capacity === null ? Number.POSITIVE_INFINITY : a.capacity - a.occupied;
          const fb = b.capacity === null ? Number.POSITIVE_INFINITY : b.capacity - b.occupied;
          return rule.strategy === 'consolidate' ? fb - fa : a.code.localeCompare(b.code);
        });
      const reason = { consolidate: 'with the same item', empty_bin: 'empty bin', any: 'free capacity', fixed: '' }[rule.strategy];
      for (const b of ranked) push(candidate(b.id, `${label}: ${reason}`, rule.id));
    }
    const fallback = await this.warehouses.suggestPutaway(tx, warehouseId, itemId);
    if (fallback) push(candidate(fallback, 'Default bin, current stock, or first empty bin', null));
    for (const b of bins.filter((x) => x.holdsItem && storable(x.id))) push(candidate(b.id, 'Already holds this item', null));

    const fitting = out.filter((c) => c.fits);
    return {
      itemSku: item.sku, quantity, recommended: fitting[0] ?? null,
      candidates: [...fitting, ...out.filter((c) => !c.fits)].slice(0, 10),
      rulesApplied: rules.length,
    };
  }

  async utilization(actor: Actor, workspaceId: string, query: z.infer<typeof utilizationQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const [wh] = await tx.query(`SELECT id, code, name FROM scm_warehouses WHERE id = $1 AND workspace_id = $2`, [query.warehouseId, workspaceId]);
      if (!wh) throw new NotFoundError('Warehouse', query.warehouseId);
      const rows = await tx.query<{ id: string; code: string; kind: string; capacity: number | null; occupied: number; skus: number; isPickable: boolean }>(
        `SELECT * FROM (${this.occupancySql}) x WHERE ($3::text IS NULL OR x.kind = $3) ORDER BY x.code`,
        [query.warehouseId, '00000000-0000-0000-0000-000000000000', query.kind ?? null],
      );
      const bins = rows.map((r) => ({
        ...r, occupied: qty(r.occupied),
        utilizationPct: r.capacity ? Math.round((r.occupied / r.capacity) * 1000) / 10 : null,
        state: r.occupied <= 0 ? 'empty' : r.capacity === null ? 'in_use' : r.occupied > r.capacity ? 'over' : r.occupied >= r.capacity * 0.95 ? 'full' : 'in_use',
      }));
      const capped = bins.filter((b) => b.capacity);
      const capacity = capped.reduce((s, b) => s + (b.capacity ?? 0), 0);
      return {
        warehouse: wh,
        summary: {
          bins: bins.length,
          empty: bins.filter((b) => b.state === 'empty').length,
          full: bins.filter((b) => b.state === 'full').length,
          over: bins.filter((b) => b.state === 'over').length,
          withCapacity: capped.length,
          utilizationPct: capacity ? Math.round((capped.reduce((s, b) => s + b.occupied, 0) / capacity) * 1000) / 10 : null,
        },
        items: bins,
      };
    });
  }
}
