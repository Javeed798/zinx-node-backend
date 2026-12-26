import { z } from 'zod';

import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess } from '../../supply/access.js';
import { contains, money, pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { AVAILABLE_SQL, SLS_SLUGS as S, slsAudit } from '../common.js';
import type { SalesStock } from '../stock.js';
import { RESERVED_SQL, STOCK_LINE_SQL } from './orders.service.js';

const uuid = z.string().uuid();

export const backorderQuery = z.object({
  warehouseId: uuid.optional(),
  itemId: uuid.optional(),
  companyId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  status: z.enum(['allocatable', 'incoming', 'partial', 'no_supply']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const allocateBody = z.object({
  warehouseId: uuid.optional(),
  itemId: uuid.optional(),
  orderIds: z.array(uuid).min(1).max(500).optional(),
});

/** Order allocation priority labels; higher numbers are served first. */
export const PRIORITIES = ['normal', 'high', 'urgent', 'critical'] as const;

type ShortLine = {
  lineId: string; lineNo: number; orderId: string; orderNumber: string; priority: number; orderDate: string; requestedDate: string | null;
  companyId: string; customerName: string; itemId: string; sku: string; itemName: string; uom: string | null; warehouseId: string;
  warehouseName: string; quantity: number; delivered: number; reserved: number; short: number; unitNet: number; free: number;
};
type Supply = { itemId: string; warehouseId: string; kind: 'purchase' | 'production'; id: string; number: string; date: string | null; quantity: number };

/** Lines on confirmed orders whose undelivered quantity is not covered by reservations, in allocation order. */
const SHORT_SQL = (where: string) => `
  SELECT l.id AS "lineId", l.line_no AS "lineNo", o.id AS "orderId", o.number AS "orderNumber", o.priority, o.order_date::text AS "orderDate",
         o.requested_date::text AS "requestedDate", o.company_id AS "companyId", c.name AS "customerName", l.item_id AS "itemId", i.sku,
         i.name AS "itemName", u.code AS uom, o.warehouse_id AS "warehouseId", w.name AS "warehouseName", l.quantity::float AS quantity,
         l.delivered_qty::float AS delivered, x.reserved::float AS reserved,
         (l.quantity - l.delivered_qty - x.reserved)::float AS short,
         CASE WHEN l.quantity > 0 THEN l.net_amount / l.quantity ELSE 0 END::float AS "unitNet",
         ${AVAILABLE_SQL('l.item_id', 'o.warehouse_id')}::float AS free
    FROM sls_order_lines l
    JOIN sls_orders o ON o.id = l.order_id
    JOIN crm_companies c ON c.id = o.company_id
    JOIN scm_warehouses w ON w.id = o.warehouse_id
    JOIN scm_items i ON i.id = l.item_id
    LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
    CROSS JOIN LATERAL (SELECT ${RESERVED_SQL('l')} AS reserved) x
   WHERE ${where} AND o.status = 'confirmed' AND NOT o.closed_short AND ${STOCK_LINE_SQL('l')}
     AND l.quantity - l.delivered_qty - x.reserved > 0.00005
   ORDER BY o.priority DESC, o.requested_date NULLS LAST, o.order_date, o.created_at, o.id, l.line_no`;

/**
 * Backorders: what confirmed orders still need beyond what is reserved, what free stock could cover now,
 * and when open purchase and production orders are expected to cover the rest (allocated in priority order).
 */
export class BackordersService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly stock: SalesStock,
  ) {}

  async backorders(actor: Actor, workspaceId: string, query: z.infer<typeof backorderQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1'];
      if (query.warehouseId) where.push(`o.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.itemId) where.push(`l.item_id = ${p.add(query.itemId)}`);
      if (query.companyId) where.push(`o.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(o.number ILIKE ${t} OR c.name ILIKE ${t} OR i.sku ILIKE ${t} OR i.name ILIKE ${t})`);
      }
      const lines = await tx.query<ShortLine>(`${SHORT_SQL(where.join(' AND '))} LIMIT 1000`, p.values);
      const supply = await this.supply(tx, workspaceId, lines);

      const free = new Map<string, number>();
      const queue = new Map<string, Supply[]>();
      for (const l of lines) {
        const key = `${l.itemId}|${l.warehouseId}`;
        if (!free.has(key)) free.set(key, Math.max(l.free, 0));
        if (!queue.has(key)) queue.set(key, supply.filter((s) => s.itemId === l.itemId && s.warehouseId === l.warehouseId).map((s) => ({ ...s })));
      }
      const rows = lines.map((l) => {
        const key = `${l.itemId}|${l.warehouseId}`;
        let need = qty(l.short);
        const now = qty(Math.min(need, free.get(key) ?? 0));
        free.set(key, qty((free.get(key) ?? 0) - now));
        need = qty(need - now);
        let eta: string | null = null;
        let covering: { kind: string; id: string; number: string } | null = null;
        for (const s of queue.get(key) ?? []) {
          if (need <= 0) break;
          if (s.quantity <= 0) continue;
          const take = Math.min(need, s.quantity);
          s.quantity = qty(s.quantity - take);
          need = qty(need - take);
          eta = s.date;
          covering = { kind: s.kind, id: s.id, number: s.number };
        }
        const status = now >= l.short - 1e-9 ? 'allocatable' : need <= 0 ? 'incoming' : now > 0 || covering ? 'partial' : 'no_supply';
        return {
          ...l,
          allocatableNow: now,
          uncovered: need,
          eta: need <= 0 && now < l.short - 1e-9 ? eta : null,
          coveredBy: covering,
          status,
          late: !!l.requestedDate && ((eta && eta > l.requestedDate) || need > 0) && status !== 'allocatable',
          valueAtRisk: money(l.short * l.unitNet),
        };
      });
      const sum = (pick: (r: (typeof rows)[number]) => number) => qty(rows.reduce((s, r) => s + pick(r), 0));
      return {
        currency: scope.settings.baseCurrency,
        priorities: PRIORITIES,
        summary: {
          lines: rows.length,
          orders: new Set(rows.map((r) => r.orderId)).size,
          customers: new Set(rows.map((r) => r.companyId)).size,
          items: new Set(rows.map((r) => r.itemId)).size,
          unitsShort: sum((r) => r.short),
          allocatableNow: sum((r) => r.allocatableNow),
          noSupply: rows.filter((r) => r.status === 'no_supply').length,
          valueAtRisk: money(rows.reduce((s, r) => s + r.valueAtRisk, 0)),
        },
        supply: supply.map((s) => ({ ...s, quantity: qty(s.quantity) })),
        ...(() => {
          const filtered = query.status ? rows.filter((r) => r.status === query.status) : rows;
          if (query.page === undefined) return { page: 1, pageSize: filtered.length || 1, total: filtered.length, pageCount: 1, rows: filtered };
          const page = pageFrom(query);
          const slice = filtered.slice(page.offset, page.offset + page.pageSize);
          return { ...paged(slice, filtered.length, page), rows: slice };
        })(),
      };
    });
  }

  /**
   * Reserves free stock for backordered lines in priority order (priority, then requested date, then order date).
   * Only free stock is used; nothing already held for another order is taken away.
   */
  async allocate(actor: Actor, workspaceId: string, body: z.infer<typeof allocateBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const p = new Params([workspaceId]);
      const where = ['o.workspace_id = $1'];
      if (body.warehouseId) where.push(`o.warehouse_id = ${p.add(body.warehouseId)}`);
      if (body.itemId) where.push(`l.item_id = ${p.add(body.itemId)}`);
      if (body.orderIds) where.push(`o.id = ANY(${p.add(body.orderIds)}::uuid[])`);
      await tx.query(
        `SELECT o.id FROM sls_orders o WHERE o.workspace_id = $1 AND o.status = 'confirmed'
            AND o.id IN (SELECT l.order_id FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id WHERE ${where.join(' AND ')})
          ORDER BY o.id FOR UPDATE`,
        p.values,
      );
      const lines = await tx.query<ShortLine>(SHORT_SQL(where.join(' AND ')), p.values);
      const byOrder = new Map<string, { orderId: string; number: string; reserved: number; lines: number }>();
      let total = 0;
      for (const l of lines) {
        const got = await this.stock.reserve(tx, scope, { id: l.orderId, number: l.orderNumber, warehouseId: l.warehouseId },
          [{ lineId: l.lineId, itemId: l.itemId, quantity: qty(l.short) }]);
        const n = got.get(l.lineId) ?? 0;
        if (n <= 0) continue;
        total = qty(total + n);
        const o = byOrder.get(l.orderId) ?? { orderId: l.orderId, number: l.orderNumber, reserved: 0, lines: 0 };
        o.reserved = qty(o.reserved + n);
        o.lines += 1;
        byOrder.set(l.orderId, o);
      }
      for (const o of byOrder.values()) {
        await slsAudit(tx, scope, 'sls_order', o.orderId, 'reserved', { reserved: o.reserved, via: 'backorder_allocation' }, o.number);
      }
      return { considered: lines.length, reserved: total, orders: [...byOrder.values()] };
    });
  }

  /** Open purchase-order and production-order quantities for the items and warehouses that are short, earliest first. */
  private async supply(tx: SqlExecutor, workspaceId: string, lines: readonly ShortLine[]): Promise<Supply[]> {
    if (lines.length === 0) return [];
    const items = [...new Set(lines.map((l) => l.itemId))];
    const purchase = await tx.query<Supply>(
      `SELECT pl.item_id AS "itemId", p.delivery_warehouse_id AS "warehouseId", 'purchase' AS kind, p.id, p.number,
              coalesce(pl.expected_date, p.expected_delivery_date)::text AS date,
              sum(greatest(pl.quantity - pl.received_qty, 0) * pl.conversion_factor)::float AS quantity
         FROM scm_po_lines pl JOIN scm_purchase_orders p ON p.id = pl.po_id
        WHERE p.workspace_id = $1 AND pl.item_id = ANY($2::uuid[]) AND p.deleted_at IS NULL AND p.drop_ship_order_id IS NULL
          AND p.status IN ('approved','sent','confirmed','partially_received') AND pl.status NOT IN ('cancelled','closed','received')
        GROUP BY pl.item_id, p.delivery_warehouse_id, p.id, p.number, 6
       HAVING sum(greatest(pl.quantity - pl.received_qty, 0)) > 0`,
      [workspaceId, items],
    );
    const production = await tx.query<Supply>(
      `SELECT m.item_id AS "itemId", m.warehouse_id AS "warehouseId", 'production' AS kind, m.id, m.number, m.due_date::text AS date,
              greatest(m.quantity - m.produced_qty - m.scrapped_qty, 0)::float AS quantity
         FROM mfg_production_orders m
        WHERE m.workspace_id = $1 AND m.item_id = ANY($2::uuid[]) AND m.status IN ('released','in_progress')
          AND m.quantity - m.produced_qty - m.scrapped_qty > 0`,
      [workspaceId, items],
    );
    return [...purchase, ...production].sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.number.localeCompare(b.number));
  }
}
