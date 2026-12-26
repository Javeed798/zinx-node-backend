import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { Actor } from '../../types/actor.js';
import { contains, money, pageFrom, paged, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import type { SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const optUuid = z.string().uuid().optional();
const paging = {
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(500).optional(),
};

/** Movements that consume stock (as opposed to moving it between bins or buckets). */
export const OUTBOUND_TYPES = ['issue', 'consumption', 'maintenance_issue', 'transfer_out', 'kit_assembly', 'kit_disassembly', 'purchase_return', 'asset_capitalization'];

export const stockCardQuery = z.object({
  itemId: z.string().uuid(),
  warehouseId: optUuid,
  batchId: optUuid,
  from: z.string().regex(ISO).optional(),
  to: z.string().regex(ISO).optional(),
  ...paging,
});
export const valuationQuery = z.object({
  asOf: z.string().regex(ISO).optional(),
  groupBy: z.enum(['item', 'warehouse', 'category']).default('item'),
  warehouseId: optUuid,
  categoryId: optUuid,
  q: z.string().trim().max(200).optional(),
  ...paging,
});
export const healthQuery = z.object({
  warehouseId: optUuid,
  categoryId: optUuid,
  q: z.string().trim().max(200).optional(),
  ...paging,
});
export const expiryQuery = healthQuery.extend({ days: z.coerce.number().int().min(1).max(730).default(90) });
export const movementHealthQuery = healthQuery.extend({
  status: z.enum(['dead', 'slow', 'flagged', 'all']).default('flagged'),
  deadDays: z.coerce.number().int().min(30).max(1095).default(180),
  slowCoverDays: z.coerce.number().int().min(30).max(1095).default(180),
});

const AGE_BUCKETS = [
  { key: 'd30', label: '0–30 days', max: 30 },
  { key: 'd60', label: '31–60 days', max: 60 },
  { key: 'd90', label: '61–90 days', max: 90 },
  { key: 'd180', label: '91–180 days', max: 180 },
  { key: 'd365', label: '181–365 days', max: 365 },
  { key: 'older', label: 'Over a year', max: Number.POSITIVE_INFINITY },
] as const;

/** Read-only inventory analytics computed straight from the stock ledger and balances. */
export class StockInsightService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, slug);
    this.ctx.access.requireAny(scope, [slug, S.stock]);
    return scope;
  }

  private async timeZone(tx: SqlExecutor, workspaceId: string): Promise<string> {
    const [row] = await tx.query<{ tz: string | null }>(`SELECT timezone AS tz FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const tz = row?.tz || 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      return 'UTC';
    }
  }

  /** Every on-hand movement of one item with opening balance and running quantity and value. */
  async stockCard(actor: Actor, workspaceId: string, query: z.infer<typeof stockCardQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stockCard);
      const cost = this.ctx.access.canSeeCost(scope);
      const [item] = await tx.query<{ id: string; sku: string; name: string; uom: string | null; trackBatch: boolean }>(
        `SELECT i.id, i.sku, i.name, u.code AS uom, i.track_batch AS "trackBatch" FROM scm_items i LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
          WHERE i.id = $1 AND i.workspace_id = $2`,
        [query.itemId, workspaceId],
      );
      if (!item) throw new NotFoundError('Item', query.itemId);
      const tz = await this.timeZone(tx, workspaceId);
      const to = query.to ?? todayIso();
      const from = query.from ?? `${to.slice(0, 8)}01`;
      if (from > to) throw new ValidationError({ from: 'Start date must be on or before the end date' });
      const p = new Params([workspaceId, query.itemId, tz, from, to]);
      const where = [`l.workspace_id = $1`, `l.item_id = $2`, `l.bucket = 'on_hand'`];
      if (query.warehouseId) where.push(`l.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.batchId) where.push(`l.batch_id = ${p.add(query.batchId)}`);
      const base = where.join(' AND ');
      const start = `($4::date::timestamp AT TIME ZONE $3)`;
      const end = `(($5::date + 1)::timestamp AT TIME ZONE $3)`;
      const [opening] = await tx.query<{ qty: number; value: number }>(
        `SELECT coalesce(sum(l.quantity), 0)::float AS qty, coalesce(sum(l.total_value), 0)::float AS value
           FROM scm_stock_ledger l WHERE ${base} AND l.occurred_at < least(${start}, ${end})`,
        p.values,
      );
      const [period] = await tx.query<{ total: number; inQty: number; outQty: number; inValue: number; outValue: number }>(
        `SELECT count(*)::int AS total,
                coalesce(sum(l.quantity) FILTER (WHERE l.quantity > 0), 0)::float AS "inQty",
                coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0), 0)::float AS "outQty",
                coalesce(sum(l.total_value) FILTER (WHERE l.quantity > 0), 0)::float AS "inValue",
                coalesce(-sum(l.total_value) FILTER (WHERE l.quantity < 0), 0)::float AS "outValue"
           FROM scm_stock_ledger l WHERE ${base} AND l.occurred_at >= ${start} AND l.occurred_at < ${end}`,
        p.values,
      );
      const page = pageFrom(query);
      const openQty = opening?.qty ?? 0;
      const openValue = opening?.value ?? 0;
      const rows = await tx.query<Record<string, unknown> & { runningQty: number; runningValue: number; unitCost: number; totalValue: number }>(
        `SELECT * FROM (
           SELECT l.id, l.seq, l.occurred_at AS "occurredAt", l.movement_type AS "movementType", l.reason_code AS "reasonCode", l.reason,
                  l.source_type AS "sourceType", l.source_id AS "sourceId", l.source_ref AS "sourceRef",
                  w.code AS "warehouseCode", loc.full_code AS "locationCode", bt.batch_no AS "batchNo",
                  greatest(l.quantity, 0)::float AS "inQty", greatest(-l.quantity, 0)::float AS "outQty",
                  l.unit_cost::float AS "unitCost", l.total_value::float AS "totalValue",
                  (${p.add(openQty)}::numeric + sum(l.quantity) OVER w)::float AS "runningQty",
                  (${p.add(openValue)}::numeric + sum(l.total_value) OVER w)::float AS "runningValue",
                  l.actor_type AS "actorType", trim(concat_ws(' ', u.first_name, u.last_name)) AS "actorName"
             FROM scm_stock_ledger l JOIN scm_warehouses w ON w.id = l.warehouse_id
             LEFT JOIN scm_locations loc ON loc.id = l.location_id LEFT JOIN scm_batches bt ON bt.id = l.batch_id
             LEFT JOIN core_users u ON u.id = l.actor_id
            WHERE ${base} AND l.occurred_at >= ${start} AND l.occurred_at < ${end}
           WINDOW w AS (ORDER BY l.occurred_at, l.seq ROWS UNBOUNDED PRECEDING)
         ) x ORDER BY x."occurredAt", x.seq LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const hide = (r: (typeof rows)[number]) => (cost ? r : { ...r, unitCost: null, totalValue: null, runningValue: null });
      const closingQty = qty(openQty + (period?.inQty ?? 0) - (period?.outQty ?? 0));
      return {
        item, from, to, timeZone: tz, currency: scope.settings.baseCurrency, canSeeCost: cost,
        opening: { qty: qty(openQty), value: cost ? money(openValue) : null },
        totals: {
          inQty: qty(period?.inQty ?? 0), outQty: qty(period?.outQty ?? 0),
          inValue: cost ? money(period?.inValue ?? 0) : null, outValue: cost ? money(period?.outValue ?? 0) : null,
        },
        closing: { qty: closingQty, value: cost ? money(openValue + (period?.inValue ?? 0) - (period?.outValue ?? 0)) : null },
        ...paged(rows.map(hide), period?.total ?? 0, page),
      };
    });
  }

  /** Quantity and value on hand at the end of a past (or the current) day, from the ledger. */
  async valuation(actor: Actor, workspaceId: string, query: z.infer<typeof valuationQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.valuation);
      if (!this.ctx.access.canSeeCost(scope)) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Inventory valuation needs the cost-view permission');
      const tz = await this.timeZone(tx, workspaceId);
      const asOf = query.asOf ?? todayIso();
      const p = new Params([workspaceId, tz, asOf]);
      const where = [`l.workspace_id = $1`, `l.bucket = 'on_hand'`, `l.occurred_at < (($3::date + 1)::timestamp AT TIME ZONE $2)`];
      if (query.warehouseId) where.push(`l.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.categoryId) where.push(`(i.category_id = ${p.add(query.categoryId)} OR i.subcategory_id = ${p.add(query.categoryId)})`);
      if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))})`);
      const group = {
        item: { key: 'i.id', cols: `i.id AS "key", i.sku AS code, i.name, u.code AS uom`, by: 'i.id, i.sku, i.name, u.code', join: 'LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id' },
        warehouse: { key: 'w.id', cols: `w.id AS "key", w.code, w.name, NULL::text AS uom`, by: 'w.id, w.code, w.name', join: 'JOIN scm_warehouses w ON w.id = l.warehouse_id' },
        category: {
          key: 'c.id', cols: `c.id AS "key", coalesce(c.code, '—') AS code, coalesce(c.name, 'Uncategorised') AS name, NULL::text AS uom`,
          by: 'c.id, c.code, c.name', join: 'LEFT JOIN scm_categories c ON c.id = i.category_id',
        },
      }[query.groupBy];
      const sql = `SELECT ${group.cols}, sum(l.quantity)::float AS qty, sum(l.total_value)::float AS value, count(DISTINCT l.item_id)::int AS items
                     FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id ${group.join}
                    WHERE ${where.join(' AND ')}
                    GROUP BY ${group.by}
                   HAVING sum(l.quantity) <> 0 OR sum(l.total_value) <> 0`;
      const page = pageFrom(query);
      const [totals] = await tx.query<{ rows: number; qty: number; value: number }>(
        `SELECT count(*)::int AS rows, coalesce(sum(qty), 0)::float AS qty, coalesce(sum(value), 0)::float AS value FROM (${sql}) g`,
        p.values,
      );
      const items = await tx.query<{ key: string | null; qty: number; value: number }>(
        `SELECT * FROM (${sql}) g ORDER BY value DESC NULLS LAST LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const total = totals?.value ?? 0;
      return {
        asOf, groupBy: query.groupBy, timeZone: tz, currency: scope.settings.baseCurrency, valuationMethod: scope.settings.valuationMethod,
        totalQty: qty(totals?.qty ?? 0), totalValue: money(total),
        ...paged(items.map((r) => ({
          ...r, qty: qty(r.qty), value: money(r.value),
          unitCost: r.qty !== 0 && query.groupBy === 'item' ? Math.round((r.value / r.qty) * 10000) / 10000 : null,
          share: total ? Math.round((r.value / total) * 1000) / 10 : null,
        })), totals?.rows ?? 0, page),
      };
    });
  }

  private filters(p: Params, query: z.infer<typeof healthQuery>, alias = 'b') {
    const where: string[] = [`${alias}.workspace_id = $1`];
    if (query.warehouseId) where.push(`${alias}.warehouse_id = ${p.add(query.warehouseId)}`);
    if (query.categoryId) where.push(`(i.category_id = ${p.add(query.categoryId)} OR i.subcategory_id = ${p.add(query.categoryId)})`);
    if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))})`);
    return where.join(' AND ');
  }

  /**
   * FIFO ageing: the quantity on hand is matched against the most recent receipts (newest first),
   * so each unit's age is the age of the receipt it most plausibly came from.
   */
  async aging(actor: Actor, workspaceId: string, query: z.infer<typeof healthQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stockHealth);
      const cost = this.ctx.access.canSeeCost(scope);
      const p = new Params([workspaceId]);
      const clause = this.filters(p, query);
      const rows = await tx.query<{ itemId: string; warehouseId: string; sku: string; name: string; warehouseCode: string; onHand: number; value: number; ages: number[] | null; qtys: number[] | null }>(
        `WITH bal AS (
           SELECT b.item_id, b.warehouse_id, sum(b.on_hand) AS on_hand, sum(b.value) AS value
             FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id AND i.deleted_at IS NULL
            WHERE ${clause} GROUP BY b.item_id, b.warehouse_id HAVING sum(b.on_hand) > 0),
         inb AS (
           SELECT l.item_id, l.warehouse_id, l.occurred_at, l.quantity,
                  sum(l.quantity) OVER (PARTITION BY l.item_id, l.warehouse_id ORDER BY l.occurred_at DESC, l.seq DESC) AS cum
             FROM scm_stock_ledger l JOIN bal ON bal.item_id = l.item_id AND bal.warehouse_id = l.warehouse_id
            WHERE l.bucket = 'on_hand' AND l.quantity > 0 AND l.movement_type <> 'bin_move'),
         alloc AS (
           SELECT x.item_id, x.warehouse_id, (current_date - x.occurred_at::date) AS age, least(x.quantity, bal.on_hand - (x.cum - x.quantity)) AS q
             FROM inb x JOIN bal ON bal.item_id = x.item_id AND bal.warehouse_id = x.warehouse_id
            WHERE x.cum - x.quantity < bal.on_hand)
         SELECT bal.item_id AS "itemId", bal.warehouse_id AS "warehouseId", i.sku, i.name, w.code AS "warehouseCode",
                bal.on_hand::float AS "onHand", bal.value::float AS value,
                array_agg(a.age ORDER BY a.age) FILTER (WHERE a.q IS NOT NULL) AS ages,
                array_agg(a.q::float ORDER BY a.age) FILTER (WHERE a.q IS NOT NULL) AS qtys
           FROM bal JOIN scm_items i ON i.id = bal.item_id JOIN scm_warehouses w ON w.id = bal.warehouse_id
           LEFT JOIN alloc a ON a.item_id = bal.item_id AND a.warehouse_id = bal.warehouse_id
          GROUP BY bal.item_id, bal.warehouse_id, i.sku, i.name, w.code, bal.on_hand, bal.value`,
        p.values,
      );
      const totals = AGE_BUCKETS.map((b) => ({ key: b.key, label: b.label, qty: 0, value: 0 }));
      const lines = rows.map((r) => {
        const unit = r.onHand > 0 ? r.value / r.onHand : 0;
        const buckets = AGE_BUCKETS.map(() => 0);
        let matched = 0;
        let weighted = 0;
        let oldest = 0;
        (r.ages ?? []).forEach((age, i) => {
          const q = r.qtys?.[i] ?? 0;
          const idx = AGE_BUCKETS.findIndex((b) => age <= b.max);
          buckets[idx] = (buckets[idx] ?? 0) + q;
          matched += q;
          weighted += q * age;
          oldest = Math.max(oldest, age);
        });
        // Stock with no matching receipt (opening balances, history before the ledger) is treated as oldest.
        const unmatched = Math.max(0, r.onHand - matched);
        if (unmatched > 1e-9) {
          buckets[AGE_BUCKETS.length - 1] = (buckets[AGE_BUCKETS.length - 1] ?? 0) + unmatched;
          weighted += unmatched * 366;
          oldest = Math.max(oldest, 366);
        }
        buckets.forEach((q, i) => {
          totals[i]!.qty += q;
          totals[i]!.value += q * unit;
        });
        return {
          itemId: r.itemId, warehouseId: r.warehouseId, sku: r.sku, name: r.name, warehouseCode: r.warehouseCode,
          onHand: qty(r.onHand), value: cost ? money(r.value) : null,
          averageAgeDays: r.onHand > 0 ? Math.round(weighted / r.onHand) : 0, oldestDays: oldest,
          buckets: Object.fromEntries(AGE_BUCKETS.map((b, i) => [b.key, { qty: qty(buckets[i] ?? 0), value: cost ? money((buckets[i] ?? 0) * unit) : null }])),
        };
      });
      lines.sort((a, b) => b.averageAgeDays - a.averageAgeDays);
      const page = pageFrom(query);
      const totalValue = totals.reduce((s, t) => s + t.value, 0);
      return {
        currency: scope.settings.baseCurrency, canSeeCost: cost,
        buckets: totals.map((t) => ({ ...t, qty: qty(t.qty), value: cost ? money(t.value) : null, share: totalValue ? Math.round((t.value / totalValue) * 1000) / 10 : null })),
        ...paged(lines.slice(page.offset, page.offset + page.pageSize), lines.length, page),
      };
    });
  }

  /** Batches expiring within `days` (or already expired) that still hold stock, in pick-first order. */
  async expiry(actor: Actor, workspaceId: string, query: z.infer<typeof expiryQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stockHealth);
      const cost = this.ctx.access.canSeeCost(scope);
      const p = new Params([workspaceId]);
      const clause = this.filters(p, query);
      const horizon = p.add(query.days);
      const sql = `
        SELECT b.item_id AS "itemId", i.sku, i.name, b.warehouse_id AS "warehouseId", w.code AS "warehouseCode", b.location_id AS "locationId",
               loc.full_code AS "locationCode", b.batch_id AS "batchId", bt.batch_no AS "batchNo", bt.expiry_date::text AS "expiryDate",
               (bt.expiry_date - current_date) AS "daysLeft", b.on_hand::float AS "onHand", b.reserved::float AS reserved, b.quarantined::float AS quarantined,
               ${cost ? 'b.value::float' : 'NULL::float'} AS value,
               rank() OVER (PARTITION BY b.item_id, b.warehouse_id ORDER BY bt.expiry_date) AS "pickRank",
               CASE WHEN bt.expiry_date < current_date THEN 'expired' WHEN bt.expiry_date <= current_date + 30 THEN 'critical' ELSE 'warning' END AS status
          FROM scm_stock_balances b JOIN scm_batches bt ON bt.id = b.batch_id JOIN scm_items i ON i.id = b.item_id
          JOIN scm_warehouses w ON w.id = b.warehouse_id LEFT JOIN scm_locations loc ON loc.id = b.location_id
         WHERE ${clause} AND bt.expiry_date IS NOT NULL AND bt.expiry_date <= current_date + ${horizon}::int AND (b.on_hand + b.quarantined) > 0`;
      const page = pageFrom(query);
      const [stats] = await tx.query<{ total: number; expired: number; critical: number; expiredValue: number; atRiskValue: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'expired')::int AS expired, count(*) FILTER (WHERE status = 'critical')::int AS critical,
                coalesce(sum(value) FILTER (WHERE status = 'expired'), 0)::float AS "expiredValue", coalesce(sum(value), 0)::float AS "atRiskValue"
           FROM (${sql}) x`,
        p.values,
      );
      const items = await tx.query(`SELECT * FROM (${sql}) x ORDER BY "expiryDate", sku LIMIT ${page.pageSize} OFFSET ${page.offset}`, p.values);
      return {
        currency: scope.settings.baseCurrency, days: query.days,
        stats: {
          expired: stats?.expired ?? 0, critical: stats?.critical ?? 0, total: stats?.total ?? 0,
          expiredValue: cost ? money(stats?.expiredValue ?? 0) : null, atRiskValue: cost ? money(stats?.atRiskValue ?? 0) : null,
        },
        ...paged(items, stats?.total ?? 0, page),
      };
    });
  }

  /**
   * Dead stock: nothing consumed for `deadDays` and nothing received recently either.
   * Slow stock: on-hand covers more than `slowCoverDays` of the last year's consumption.
   */
  async movement(actor: Actor, workspaceId: string, query: z.infer<typeof movementHealthQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.stockHealth);
      const cost = this.ctx.access.canSeeCost(scope);
      const p = new Params([workspaceId]);
      const clause = this.filters(p, query);
      const out = p.add(OUTBOUND_TYPES);
      const dead = p.add(query.deadDays);
      const slow = p.add(query.slowCoverDays);
      const sql = `
        WITH bal AS (
          SELECT b.item_id, b.warehouse_id, sum(b.on_hand) AS on_hand, sum(b.value) AS value
            FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id AND i.deleted_at IS NULL AND i.item_type <> 'service'
           WHERE ${clause} GROUP BY b.item_id, b.warehouse_id HAVING sum(b.on_hand) > 0),
        mv AS (
          SELECT l.item_id, l.warehouse_id,
                 max(l.occurred_at) FILTER (WHERE l.quantity < 0 AND l.movement_type = ANY(${out}::text[])) AS last_out,
                 max(l.occurred_at) FILTER (WHERE l.quantity > 0 AND l.movement_type <> 'bin_move') AS last_in,
                 coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0 AND l.movement_type = ANY(${out}::text[]) AND l.occurred_at > now() - interval '365 days'), 0) AS out_365,
                 coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0 AND l.movement_type = ANY(${out}::text[]) AND l.occurred_at > now() - interval '90 days'), 0) AS out_90
            FROM scm_stock_ledger l JOIN bal ON bal.item_id = l.item_id AND bal.warehouse_id = l.warehouse_id
           WHERE l.bucket = 'on_hand'
           GROUP BY l.item_id, l.warehouse_id)
        SELECT bal.item_id AS "itemId", i.sku, i.name, bal.warehouse_id AS "warehouseId", w.code AS "warehouseCode",
               bal.on_hand::float AS "onHand", ${cost ? 'bal.value::float' : 'NULL::float'} AS value,
               mv.last_out AS "lastIssuedAt", mv.last_in AS "lastReceivedAt",
               (current_date - coalesce(mv.last_out, mv.last_in)::date) AS "idleDays",
               coalesce(mv.out_365, 0)::float AS "usage365", coalesce(mv.out_90, 0)::float AS "usage90",
               CASE WHEN coalesce(mv.out_365, 0) > 0 THEN round(bal.on_hand / (mv.out_365 / 365.0))::int END AS "coverDays",
               CASE WHEN bal.on_hand > 0 THEN round(coalesce(mv.out_365, 0) / bal.on_hand, 2)::float END AS turns,
               CASE
                 WHEN (mv.last_out IS NULL OR mv.last_out < now() - make_interval(days => ${dead}::int))
                  AND (mv.last_in IS NULL OR mv.last_in < now() - make_interval(days => ${dead}::int)) THEN 'dead'
                 WHEN coalesce(mv.out_365, 0) = 0 OR bal.on_hand / (mv.out_365 / 365.0) > ${slow}::int THEN 'slow'
                 ELSE 'active'
               END AS status
          FROM bal JOIN scm_items i ON i.id = bal.item_id JOIN scm_warehouses w ON w.id = bal.warehouse_id
          LEFT JOIN mv ON mv.item_id = bal.item_id AND mv.warehouse_id = bal.warehouse_id`;
      const filter = query.status === 'all' ? 'TRUE' : query.status === 'flagged' ? `status IN ('dead','slow')` : `status = ${p.add(query.status)}`;
      const page = pageFrom(query);
      const [stats] = await tx.query<{ dead: number; slow: number; active: number; deadValue: number; slowValue: number; totalValue: number; rows: number }>(
        `SELECT count(*) FILTER (WHERE status = 'dead')::int AS dead, count(*) FILTER (WHERE status = 'slow')::int AS slow,
                count(*) FILTER (WHERE status = 'active')::int AS active,
                coalesce(sum(value) FILTER (WHERE status = 'dead'), 0)::float AS "deadValue",
                coalesce(sum(value) FILTER (WHERE status = 'slow'), 0)::float AS "slowValue",
                coalesce(sum(value), 0)::float AS "totalValue", count(*) FILTER (WHERE ${filter})::int AS rows
           FROM (${sql}) x`,
        p.values,
      );
      const items = await tx.query(
        `SELECT * FROM (${sql}) x WHERE ${filter} ORDER BY (status = 'dead') DESC, value DESC NULLS LAST, "idleDays" DESC NULLS FIRST
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return {
        currency: scope.settings.baseCurrency, deadDays: query.deadDays, slowCoverDays: query.slowCoverDays,
        stats: {
          dead: stats?.dead ?? 0, slow: stats?.slow ?? 0, active: stats?.active ?? 0,
          deadValue: cost ? money(stats?.deadValue ?? 0) : null, slowValue: cost ? money(stats?.slowValue ?? 0) : null,
          flaggedShare: stats?.totalValue ? Math.round((((stats.deadValue ?? 0) + (stats.slowValue ?? 0)) / stats.totalValue) * 1000) / 10 : null,
        },
        ...paged(items, stats?.rows ?? 0, page),
      };
    });
  }
}
