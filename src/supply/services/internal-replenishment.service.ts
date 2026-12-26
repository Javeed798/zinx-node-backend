import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { loadSettings, type SupplyScope } from '../access.js';
import { audit, contains, nextNumber, Params, qrToken, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { allocateFefo } from '../fefo.js';
import type { StockService } from './stock.service.js';

const S = SUPPLY_SLUGS;

export const replRuleBody = z.object({
  warehouseId: z.string().uuid(),
  sourceWarehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  minQty: z.number().min(0),
  maxQty: z.number().positive(),
  multipleQty: z.number().positive().default(1),
  isActive: z.boolean().default(true),
});
export const replRulePatch = replRuleBody.omit({ warehouseId: true, itemId: true }).partial();
export const replRuleQuery = z.object({
  warehouseId: z.string().uuid().optional(),
  below: z.enum(['true', 'false']).optional(),
  q: z.string().trim().max(200).optional(),
});
export const replRunBody = z.object({
  warehouseId: z.string().uuid().optional(),
  ruleIds: z.array(z.string().uuid()).max(1000).optional(),
  submit: z.boolean().default(false),
});

/** Inbound transfer statuses whose remaining quantity already counts toward a destination's position. */
const INBOUND = ['draft', 'pending_approval', 'approved', 'in_transit', 'partially_received'];

type RulePosition = {
  id: string;
  warehouseId: string;
  warehouseCode: string;
  sourceWarehouseId: string;
  sourceCode: string;
  itemId: string;
  sku: string;
  name: string;
  trackBatch: boolean;
  minQty: number;
  maxQty: number;
  multipleQty: number;
  isActive: boolean;
  onHand: number;
  reserved: number;
  inbound: number;
  position: number;
  sourceFree: number;
  lastRunAt: string | null;
  createdBy: string | null;
};

/**
 * Min/max replenishment between internal warehouses: when a destination's position
 * (free stock + open inbound transfers) is at or below min, a draft transfer tops it up to
 * max in multiples, limited to what the source can spare. Proposals are grouped into one
 * transfer per source → destination route and go through the normal transfer approval.
 */
export class InternalReplenishmentService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly stock: StockService,
  ) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.internalReplenishment);
    this.ctx.access.requireAny(scope, [S.internalReplenishment, S.transfers]);
    return scope;
  }

  private async positions(tx: SqlExecutor, workspaceId: string, filter: { warehouseId?: string; ruleIds?: string[]; q?: string; activeOnly?: boolean; lock?: boolean }) {
    const p = new Params([workspaceId, INBOUND]);
    const where = ['r.workspace_id = $1'];
    if (filter.warehouseId) where.push(`r.warehouse_id = ${p.add(filter.warehouseId)}`);
    if (filter.ruleIds?.length) where.push(`r.id = ANY(${p.add(filter.ruleIds)}::uuid[])`);
    if (filter.activeOnly) where.push('r.is_active');
    if (filter.q) where.push(`(i.sku ILIKE ${p.add(contains(filter.q))} OR i.name ILIKE ${p.add(contains(filter.q))})`);
    return tx.query<RulePosition>(
      `SELECT r.id, r.warehouse_id AS "warehouseId", w.code AS "warehouseCode", r.source_warehouse_id AS "sourceWarehouseId", sw.code AS "sourceCode",
              r.item_id AS "itemId", i.sku, i.name, i.track_batch AS "trackBatch", r.min_qty::float AS "minQty", r.max_qty::float AS "maxQty",
              r.multiple_qty::float AS "multipleQty", r.is_active AS "isActive", r.last_run_at AS "lastRunAt", r.created_by AS "createdBy",
              coalesce(d.on_hand, 0)::float AS "onHand", coalesce(d.reserved, 0)::float AS reserved, coalesce(t.inbound, 0)::float AS inbound,
              (coalesce(d.on_hand, 0) - coalesce(d.reserved, 0) + coalesce(t.inbound, 0))::float AS position,
              greatest(coalesce(s.free, 0), 0)::float AS "sourceFree"
         FROM scm_replenishment_rules r
         JOIN scm_items i ON i.id = r.item_id JOIN scm_warehouses w ON w.id = r.warehouse_id JOIN scm_warehouses sw ON sw.id = r.source_warehouse_id
         LEFT JOIN LATERAL (SELECT sum(b.on_hand) AS on_hand, sum(b.reserved) AS reserved FROM scm_stock_balances b
                             WHERE b.item_id = r.item_id AND b.warehouse_id = r.warehouse_id) d ON true
         LEFT JOIN LATERAL (SELECT sum(b.on_hand - b.reserved) AS free FROM scm_stock_balances b
                             LEFT JOIN scm_batches bt ON bt.id = b.batch_id
                             WHERE b.item_id = r.item_id AND b.warehouse_id = r.source_warehouse_id AND b.variant_id IS NULL
                               AND (bt.expiry_date IS NULL OR bt.expiry_date >= current_date)) s ON true
         LEFT JOIN LATERAL (SELECT sum(greatest(l.requested_qty - l.received_qty - l.damaged_qty, 0)) AS inbound
                              FROM scm_stock_transfer_lines l JOIN scm_stock_transfers x ON x.id = l.transfer_id
                             WHERE l.item_id = r.item_id AND x.to_warehouse_id = r.warehouse_id AND x.status = ANY($2::text[])) t ON true
        WHERE ${where.join(' AND ')}
        ORDER BY w.code, i.sku
        ${filter.lock ? 'FOR UPDATE OF r' : ''}`,
      p.values,
    );
  }

  /** Quantity to move for one rule (0 when not triggered or the source has nothing to spare). */
  static proposal(r: Pick<RulePosition, 'position' | 'minQty' | 'maxQty' | 'multipleQty' | 'sourceFree'>) {
    if (r.position > r.minQty) return { triggered: false, quantity: 0, shortBy: 0 };
    const need = Math.max(0, r.maxQty - r.position);
    const wanted = Math.ceil(need / r.multipleQty - 1e-9) * r.multipleQty;
    const spare = Math.floor(r.sourceFree / r.multipleQty + 1e-9) * r.multipleQty;
    const quantity = qty(Math.min(wanted, spare));
    return { triggered: true, quantity, shortBy: qty(wanted - quantity) };
  }

  async rules(actor: Actor, workspaceId: string, query: z.infer<typeof replRuleQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const rows = (await this.positions(tx, workspaceId, { warehouseId: query.warehouseId, q: query.q }))
        .map((r) => ({ ...r, ...InternalReplenishmentService.proposal(r) }));
      const items = query.below === 'true' ? rows.filter((r) => r.triggered) : rows;
      return {
        items,
        stats: { rules: rows.length, triggered: rows.filter((r) => r.triggered && r.isActive).length, short: rows.filter((r) => r.isActive && r.shortBy > 0).length },
      };
    });
  }

  private async validate(tx: SqlExecutor, workspaceId: string, body: { warehouseId?: string; sourceWarehouseId?: string; itemId?: string; minQty?: number; maxQty?: number }) {
    if (body.warehouseId && body.sourceWarehouseId && body.warehouseId === body.sourceWarehouseId) {
      throw new ValidationError({ sourceWarehouseId: 'Replenish from a different warehouse' });
    }
    if (body.minQty !== undefined && body.maxQty !== undefined && body.maxQty <= body.minQty) throw new ValidationError({ maxQty: 'Max must be greater than min' });
    const ids = [body.warehouseId, body.sourceWarehouseId].filter((x): x is string => !!x);
    if (ids.length) {
      const [n] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM scm_warehouses WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'inactive' AND id = ANY($2::uuid[])`,
        [workspaceId, [...new Set(ids)]],
      );
      if ((n?.n ?? 0) !== new Set(ids).size) throw new ValidationError({ warehouseId: 'Unknown or inactive warehouse' });
    }
    if (body.itemId) {
      const [item] = await tx.query<{ type: string }>(`SELECT item_type AS type FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.itemId, workspaceId]);
      if (!item) throw new ValidationError({ itemId: 'Unknown item' });
      if (item.type === 'service') throw new ValidationError({ itemId: 'Services are not stocked' });
    }
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof replRuleBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.internalReplenishment, AccessLevel.WRITE);
      await this.validate(tx, workspaceId, body);
      const [dup] = await tx.query(`SELECT 1 AS x FROM scm_replenishment_rules WHERE warehouse_id = $1 AND item_id = $2`, [body.warehouseId, body.itemId]);
      if (dup) throw new ConflictError('REPLENISHMENT_RULE_EXISTS', 'This item already has a replenishment rule for that warehouse');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_replenishment_rules (id, workspace_id, warehouse_id, source_warehouse_id, item_id, min_qty, max_qty, multiple_qty, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, body.warehouseId, body.sourceWarehouseId, body.itemId, body.minQty, body.maxQty, body.multipleQty, body.isActive, scope.userId],
      );
      await auditOf(tx, scope, 'replenishment_rule', id, 'created', body);
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof replRulePatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.internalReplenishment, AccessLevel.UPDATE);
      const [rule] = await tx.query<{ warehouseId: string; sourceWarehouseId: string; minQty: number; maxQty: number }>(
        `SELECT warehouse_id AS "warehouseId", source_warehouse_id AS "sourceWarehouseId", min_qty::float AS "minQty", max_qty::float AS "maxQty"
           FROM scm_replenishment_rules WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!rule) throw new NotFoundError('Replenishment rule', id);
      await this.validate(tx, workspaceId, { ...rule, ...body });
      const cols: Record<string, unknown> = {
        source_warehouse_id: body.sourceWarehouseId, min_qty: body.minQty, max_qty: body.maxQty, multiple_qty: body.multipleQty, is_active: body.isActive,
      };
      const entries = Object.entries(cols).filter(([, v]) => v !== undefined);
      if (entries.length) {
        await tx.query(
          `UPDATE scm_replenishment_rules SET ${entries.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
          [id, ...entries.map(([, v]) => v)],
        );
      }
      await auditOf(tx, scope, 'replenishment_rule', id, 'updated', body);
      return { id };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.internalReplenishment, AccessLevel.DELETE);
      const rows = await tx.query(`DELETE FROM scm_replenishment_rules WHERE id = $1 AND workspace_id = $2 RETURNING id`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Replenishment rule', id);
      await auditOf(tx, scope, 'replenishment_rule', id, 'deleted', {});
      return { ok: true };
    });
  }

  async run(actor: Actor, workspaceId: string, body: z.infer<typeof replRunBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.transfers, AccessLevel.WRITE, 'Raising replenishment transfers needs transfer write access');
      return this.runTx(tx, workspaceId, body, scope.userId, scope);
    });
  }

  private async runTx(tx: SqlExecutor, workspaceId: string, body: z.infer<typeof replRunBody>, userId: string, scope: SupplyScope | null) {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('scm_internal_replenishment'), hashtext($1))`, [workspaceId]);
    const rows = await this.positions(tx, workspaceId, { warehouseId: body.warehouseId, ruleIds: body.ruleIds, activeOnly: true, lock: true });
    const routes = new Map<string, { from: string; to: string; fromCode: string; toCode: string; lines: { rule: RulePosition; quantity: number }[] }>();
    const skipped: { ruleId: string; sku: string; reason: string }[] = [];
    for (const r of rows) {
      const p = InternalReplenishmentService.proposal(r);
      if (!p.triggered) continue;
      if (p.quantity <= 0) {
        skipped.push({ ruleId: r.id, sku: r.sku, reason: `${r.sourceCode} has nothing to spare` });
        continue;
      }
      const key = `${r.sourceWarehouseId}|${r.warehouseId}`;
      const route = routes.get(key) ?? { from: r.sourceWarehouseId, to: r.warehouseId, fromCode: r.sourceCode, toCode: r.warehouseCode, lines: [] };
      route.lines.push({ rule: r, quantity: p.quantity });
      routes.set(key, route);
      if (p.shortBy > 0) skipped.push({ ruleId: r.id, sku: r.sku, reason: `Short by ${p.shortBy} at ${r.sourceCode}` });
    }
    const settings = scope?.settings ?? (await loadSettings(tx, workspaceId));
    const [ws] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const created: { id: string; number: string; from: string; to: string; lines: number; status: string }[] = [];
    for (const route of routes.values()) {
      const lineRows: unknown[][] = [];
      for (const { rule, quantity } of route.lines) {
        if (rule.trackBatch) {
          const picks = await allocateFefo(tx, { itemId: rule.itemId, warehouseId: rule.sourceWarehouseId, quantity, sku: rule.sku, partial: true });
          for (const pick of picks) lineRows.push([rule.itemId, pick.batchId, pick.locationId, pick.quantity]);
        } else {
          lineRows.push([rule.itemId, null, null, quantity]);
        }
      }
      if (!lineRows.length) continue;
      const id = randomUUID();
      const number = await nextNumber(tx, ws!.organizationId, 'transfer', settings.prefixes);
      await tx.query(
        `INSERT INTO scm_stock_transfers (id, organization_id, workspace_id, number, kind, from_warehouse_id, to_warehouse_id, status, qr_token, notes, created_by, origin)
         VALUES ($1,$2,$3,$4,'warehouse',$5,$6,'draft',$7,$8,$9,'replenishment')`,
        [id, ws!.organizationId, workspaceId, number, route.from, route.to, qrToken(), `Min/max replenishment ${route.fromCode} → ${route.toCode}`, userId],
      );
      await bulkInsert(
        tx,
        'scm_stock_transfer_lines',
        ['id', 'transfer_id', 'item_id', 'batch_id', 'from_location_id', 'serial_nos', 'requested_qty'],
        lineRows.map(([itemId, batchId, locationId, quantity]) => [randomUUID(), id, itemId, batchId, locationId, [], quantity]),
      );
      const data = { origin: 'replenishment', lines: lineRows.length };
      if (scope) await auditOf(tx, scope, 'transfer', id, 'created', data, number);
      else await audit(tx, { organizationId: ws!.organizationId, workspaceId, actor: { type: 'system', id: null }, entity: 'transfer', entityId: id, entityRef: number, action: 'created', data });
      let status = 'draft';
      if (body.submit && scope) status = (await this.stock.submitTransferTx(tx, scope, id)).status;
      created.push({ id, number, from: route.fromCode, to: route.toCode, lines: lineRows.length, status });
    }
    if (rows.length) await tx.query(`UPDATE scm_replenishment_rules SET last_run_at = now() WHERE id = ANY($1::uuid[])`, [rows.map((r) => r.id)]);
    if (created.length) {
      const owners = await holdersOf(tx, workspaceId, S.transfers, AccessLevel.UPDATE);
      await this.ctx.notifier.notifyMany(tx, owners, {
        workspaceId, kind: 'supply.replenishment.transfers', title: `${created.length} replenishment transfer(s) raised`,
        body: created.map((c) => `${c.number}: ${c.from} → ${c.to}`).join(', '),
        actionUrl: pageLink(ws!.organizationId, workspaceId, 'transfers'), metadata: { transferIds: created.map((c) => c.id) }, actorId: scope?.userId ?? null,
      });
    }
    return { created, skipped };
  }

  /** Automation: tops up every triggered rule as draft transfers (owned by the rule's creator). */
  async scheduledTick(workspaceId: string): Promise<{ transfers: number }> {
    const [owner] = await this.ctx.sql.read((tx) =>
      tx.query<{ userId: string }>(
        `SELECT created_by AS "userId" FROM scm_replenishment_rules WHERE workspace_id = $1 AND is_active AND created_by IS NOT NULL ORDER BY updated_at DESC LIMIT 1`,
        [workspaceId],
      ),
    );
    if (!owner) return { transfers: 0 };
    const r = await this.ctx.sql.run((tx) => this.runTx(tx, workspaceId, { submit: false }, owner.userId, null));
    return { transfers: r.created.length };
  }
}
