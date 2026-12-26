import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import type { PickedStock, SalesStock } from '../stock.js';
import { refreshWaveStatus } from '../wave-status.js';
import { refreshOrderStatus, STOCK_LINE_SQL } from './orders.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const deliveryBody = z.object({
  orderId: z.string().uuid(),
  lines: z.array(z.object({ orderLineId: z.string().uuid(), quantity: z.coerce.number().min(0).max(1e9) })).max(300).optional(),
  shipDate: z.string().regex(ISO_DATE).nullable().optional(),
  carrier: text(120),
  trackingNo: text(120),
  notes: text(2000),
  ship: z.boolean().default(true),
});
export const deliveryPatch = z.object({
  shipDate: z.string().regex(ISO_DATE).nullable().optional(),
  carrier: text(120),
  trackingNo: text(120),
  notes: text(2000),
});
export const deliveryListQuery = z.object({
  status: z.enum(['draft', 'shipped', 'cancelled', 'all']).optional(),
  orderId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

type DeliveryRow = { id: string; number: string; status: string; orderId: string; orderNumber: string; warehouseId: string; waveId: string | null; stage: string };

/** Delivery notes: pick what a confirmed order still owes, then post the goods issue to the stock ledger. */
export class FulfillmentService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly stock: SalesStock,
  ) {}

  async deliveries(actor: Actor, workspaceId: string, query: z.infer<typeof deliveryListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['d.workspace_id = $1'];
      if (query.status && query.status !== 'all') where.push(`d.status = ${p.add(query.status)}`);
      if (query.orderId) where.push(`d.order_id = ${p.add(query.orderId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(d.number ILIKE ${t} OR o.number ILIKE ${t} OR c.name ILIKE ${t} OR d.tracking_no ILIKE ${t})`);
      }
      const from = `sls_deliveries d JOIN sls_orders o ON o.id = d.order_id JOIN crm_companies c ON c.id = o.company_id
                    JOIN scm_warehouses w ON w.id = d.warehouse_id WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const canSeeCost = this.access.canSeeCost(scope);
      const items = await tx.query(
        `SELECT d.id, d.number, d.status, d.order_id AS "orderId", o.number AS "orderNumber", c.name AS "customerName",
                w.name AS "warehouseName", d.ship_date::text AS "shipDate", d.carrier, d.tracking_no AS "trackingNo",
                ${canSeeCost ? 'd.cogs_value::float' : 'NULL::float'} AS "cogsValue", d.currency,
                (SELECT count(*)::int FROM sls_delivery_lines dl WHERE dl.delivery_id = d.id) AS "lineCount",
                (SELECT sum(dl.quantity)::float FROM sls_delivery_lines dl WHERE dl.delivery_id = d.id) AS quantity,
                d.shipped_at AS "shippedAt", d.created_at AS "createdAt", d.stage, d.wave_id AS "waveId",
                (SELECT wv.number FROM sls_waves wv WHERE wv.id = d.wave_id) AS "waveNumber"
           FROM ${from}
          ORDER BY (d.status = 'draft') DESC, coalesce(d.shipped_at, d.created_at) DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { currency: scope.settings.baseCurrency, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async delivery(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      return this.loadDelivery(tx, scope, id);
    });
  }

  private async loadDelivery(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query(
      `SELECT d.id, d.number, d.status, d.order_id AS "orderId", o.number AS "orderNumber", o.customer_po AS "customerPo",
              o.company_id AS "companyId", c.name AS "customerName", o.ship_to AS "shipTo",
              trim(concat_ws(' ', ct.first_name, ct.last_name)) AS "contactName",
              d.warehouse_id AS "warehouseId", w.name AS "warehouseName", d.ship_date::text AS "shipDate", d.carrier,
              d.tracking_no AS "trackingNo", d.notes, d.cogs_value::float AS "cogsValue", d.currency,
              d.shipped_at AS "shippedAt", trim(concat_ws(' ', su.first_name, su.last_name)) AS "shippedByName", d.created_at AS "createdAt",
              d.drop_ship AS "dropShip", d.wave_id AS "waveId", wv.number AS "waveNumber", d.stage
         FROM sls_deliveries d
         LEFT JOIN sls_waves wv ON wv.id = d.wave_id
         JOIN sls_orders o ON o.id = d.order_id
         JOIN crm_companies c ON c.id = o.company_id
         JOIN scm_warehouses w ON w.id = d.warehouse_id
         LEFT JOIN crm_contacts ct ON ct.id = o.contact_id
         LEFT JOIN core_users su ON su.id = d.shipped_by
        WHERE d.id = $1 AND d.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const delivery = rows[0] as Record<string, unknown> | undefined;
    if (!delivery) throw new NotFoundError('Delivery', id);
    const canSeeCost = this.access.canSeeCost(scope);
    const lines = await tx.query(
      `SELECT dl.id, dl.order_line_id AS "orderLineId", ol.line_no AS "lineNo", dl.item_id AS "itemId", i.sku, i.name AS "itemName",
              ol.description, u.code AS uom, dl.quantity::float AS quantity, ol.quantity::float AS "orderedQty",
              ${canSeeCost ? 'dl.unit_cost::float' : 'NULL::float'} AS "unitCost", ${canSeeCost ? 'dl.value::float' : 'NULL::float'} AS value
         FROM sls_delivery_lines dl
         JOIN sls_order_lines ol ON ol.id = dl.order_line_id
         JOIN scm_items i ON i.id = dl.item_id
         LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE dl.delivery_id = $1 ORDER BY ol.line_no`,
      [id],
    );
    const packages = await tx.query(
      `SELECT p.id, p.number, p.package_type AS "packageType", p.weight_kg::float AS "weightKg", p.length_cm::float AS "lengthCm",
              p.width_cm::float AS "widthCm", p.height_cm::float AS "heightCm", p.tracking_no AS "trackingNo",
              coalesce(json_agg(json_build_object('deliveryLineId', pl.delivery_line_id, 'quantity', pl.quantity::float)) FILTER (WHERE pl.id IS NOT NULL), '[]') AS lines
         FROM sls_packages p LEFT JOIN sls_package_lines pl ON pl.package_id = p.id
        WHERE p.delivery_id = $1 GROUP BY p.id ORDER BY p.number`,
      [id],
    );
    return { ...delivery, cogsValue: canSeeCost ? delivery.cogsValue : null, lines, packages };
  }

  async createDelivery(actor: Actor, workspaceId: string, body: z.infer<typeof deliveryBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      const id = await this.createInTx(tx, scope, body);
      return this.loadDelivery(tx, scope, id);
    });
  }

  /** Creates a delivery note for what the order still owes (or the given lines) inside the caller's transaction. */
  async createInTx(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof deliveryBody>): Promise<string> {
    const { workspaceId, actor } = scope;
    const orders = await tx.query<{ id: string; number: string; status: string; warehouseId: string; currency: string }>(
      `SELECT id, number, status, warehouse_id AS "warehouseId", currency FROM sls_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [body.orderId, workspaceId],
    );
    const order = orders[0];
    if (!order) throw new NotFoundError('Sales order', body.orderId);
    if (order.status !== 'confirmed') throw new ConflictError('SLS_ORDER_STATE', `A ${order.status} order cannot be shipped`);
    const open = await tx.query<{ id: string; itemId: string; sku: string; open: number }>(
      `SELECT l.id, l.item_id AS "itemId", i.sku,
              (l.quantity - l.delivered_qty - coalesce((SELECT sum(dl.quantity) FROM sls_delivery_lines dl JOIN sls_deliveries d ON d.id = dl.delivery_id
                                                         WHERE dl.order_line_id = l.id AND d.status = 'draft'), 0))::float AS open
         FROM sls_order_lines l JOIN scm_items i ON i.id = l.item_id
        WHERE l.order_id = $1 AND ${STOCK_LINE_SQL('l')} ORDER BY l.line_no`,
      [order.id],
    );
    const byId = new Map(open.map((l) => [l.id, l]));
    const picks: { orderLineId: string; itemId: string; sku: string; quantity: number }[] = [];
    if (body.lines) {
      for (const [i, line] of body.lines.entries()) {
        if (line.quantity <= 0) continue;
        const ol = byId.get(line.orderLineId);
        if (!ol) throw new ValidationError({ [`lines.${i}.orderLineId`]: 'Not a stock line of this order' });
        if (line.quantity > ol.open + 1e-9) throw new ValidationError({ [`lines.${i}.quantity`]: `Only ${qty(Math.max(ol.open, 0))} of ${ol.sku} is left to ship` });
        picks.push({ orderLineId: ol.id, itemId: ol.itemId, sku: ol.sku, quantity: qty(line.quantity) });
      }
    } else {
      for (const ol of open) if (ol.open > 0) picks.push({ orderLineId: ol.id, itemId: ol.itemId, sku: ol.sku, quantity: qty(ol.open) });
    }
    if (picks.length === 0) throw new ConflictError('SLS_NOTHING_TO_SHIP', 'Nothing is left to ship on this order');

    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'sls_delivery', { ...SLS_PREFIXES, ...scope.settings.prefixes });
    await tx.query(
      `INSERT INTO sls_deliveries (id, organization_id, workspace_id, number, order_id, warehouse_id, ship_date, carrier, tracking_no, notes, currency, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, scope.organizationId, workspaceId, number, order.id, order.warehouseId, body.shipDate ?? null, body.carrier ?? null,
        body.trackingNo ?? null, body.notes ?? null, order.currency, actor.userId],
    );
    for (const pick of picks) {
      await tx.query(
        `INSERT INTO sls_delivery_lines (id, delivery_id, workspace_id, order_line_id, item_id, quantity) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), id, workspaceId, pick.orderLineId, pick.itemId, pick.quantity],
      );
    }
    await slsAudit(tx, scope, 'sls_delivery', id, 'created', { orderId: order.id, lines: picks.length }, number);
    if (body.ship) await this.shipIn(tx, scope, id);
    return id;
  }

  async ship(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      await this.shipIn(tx, scope, id);
      return this.loadDelivery(tx, scope, id);
    });
  }

  /** Posts the goods issue: consumes the order's reservations, then free stock, and books cost of goods sold. */
  private async shipIn(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const delivery = await this.lock(tx, scope.workspaceId, id);
    if (delivery.status !== 'draft') throw new ConflictError('SLS_DELIVERY_STATE', `This delivery is already ${delivery.status}`);
    const orders = await tx.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 FOR UPDATE`, [delivery.orderId]);
    if (orders[0]?.status !== 'confirmed') throw new ConflictError('SLS_ORDER_STATE', `The order is ${orders[0]?.status ?? 'missing'}`);
    const lines = await tx.query<{ id: string; orderLineId: string; itemId: string; sku: string; quantity: number; left: number }>(
      `SELECT dl.id, dl.order_line_id AS "orderLineId", dl.item_id AS "itemId", i.sku, dl.quantity::float AS quantity,
              (ol.quantity - ol.delivered_qty)::float AS left
         FROM sls_delivery_lines dl JOIN sls_order_lines ol ON ol.id = dl.order_line_id JOIN scm_items i ON i.id = dl.item_id
        WHERE dl.delivery_id = $1 ORDER BY ol.line_no FOR UPDATE OF ol`,
      [id],
    );
    for (const line of lines) {
      if (line.quantity > line.left + 1e-9) {
        throw new ConflictError('SLS_OVER_DELIVERY', `Only ${qty(Math.max(line.left, 0))} of ${line.sku} is left to ship on ${delivery.orderNumber}`);
      }
    }
    let values: number[];
    if (delivery.waveId) {
      if (delivery.stage !== 'packed') {
        throw new ConflictError('SLS_DELIVERY_STAGE', delivery.stage === 'picked' ? `Pack ${delivery.number} before shipping it` : `${delivery.number} is still being picked`);
      }
      const picks = await tx.query<PickedStock>(
        `SELECT t.delivery_line_id AS "deliveryLineId", t.reservation_id AS "reservationId", t.item_id AS "itemId", i.sku,
                t.location_id AS "locationId", t.batch_id AS "batchId", t.picked_qty::float AS quantity
           FROM sls_pick_tasks t JOIN scm_items i ON i.id = t.item_id
          WHERE t.delivery_id = $1 AND t.status IN ('picked','short') AND t.picked_qty > 0 ORDER BY t.seq FOR UPDATE OF t`,
        [id],
      );
      const byLine = await this.stock.shipPicked(tx, scope, delivery, picks);
      values = lines.map((l) => byLine.get(l.id) ?? 0);
      await tx.query(`UPDATE sls_pick_tasks SET status = 'done' WHERE delivery_id = $1 AND status IN ('picked','short')`, [id]);
    } else {
      const claimed = await tx.query<{ sku: string; wave: string }>(
        `SELECT i.sku, w.number AS wave FROM sls_pick_tasks t
           JOIN sls_delivery_lines dl ON dl.id = t.delivery_line_id JOIN sls_waves w ON w.id = t.wave_id JOIN scm_items i ON i.id = t.item_id
          WHERE dl.order_line_id = ANY($1::uuid[]) AND t.delivery_id <> $2 AND t.status IN ('open','picked','short') LIMIT 1`,
        [lines.map((l) => l.orderLineId), id],
      );
      if (claimed[0]) throw new ConflictError('SLS_LINE_IN_WAVE', `${claimed[0].sku} on this order is being picked on wave ${claimed[0].wave}; ship it from there`);
      values = await this.stock.ship(tx, scope, delivery, lines.map((l) => ({
        deliveryLineId: l.id, orderLineId: l.orderLineId, itemId: l.itemId, sku: l.sku, quantity: l.quantity,
      })));
    }
    let total = 0;
    for (const [i, line] of lines.entries()) {
      const value = money(values[i] ?? 0);
      total += value;
      await tx.query(`UPDATE sls_delivery_lines SET unit_cost = $2, value = $3 WHERE id = $1`, [line.id, line.quantity > 0 ? value / line.quantity : 0, value]);
      await tx.query(
        `UPDATE sls_order_lines SET delivered_qty = delivered_qty + $2, cogs_value = cogs_value + $3 WHERE id = $1`,
        [line.orderLineId, line.quantity, value],
      );
    }
    await tx.query(
      `UPDATE sls_deliveries SET status = 'shipped', cogs_value = $2, ship_date = coalesce(ship_date, current_date), shipped_at = now(),
              shipped_by = $3, updated_at = now() WHERE id = $1`,
      [id, money(total), scope.actor.userId],
    );
    await refreshOrderStatus(tx, delivery.orderId);
    await refreshWaveStatus(tx, delivery.waveId);
    await slsAudit(tx, scope, 'sls_delivery', id, 'shipped', { cogs: money(total) }, delivery.number);
  }

  async updateDelivery(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof deliveryPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      const delivery = await this.lock(tx, workspaceId, id);
      if (delivery.status === 'cancelled') throw new ConflictError('SLS_DELIVERY_STATE', 'This delivery is cancelled');
      if (body.shipDate !== undefined && delivery.status !== 'draft') throw new ConflictError('SLS_DELIVERY_STATE', 'The ship date is fixed once goods are issued');
      const sets: string[] = [];
      const p = new Params([id]);
      if (body.shipDate !== undefined) sets.push(`ship_date = ${p.add(body.shipDate)}`);
      if (body.carrier !== undefined) sets.push(`carrier = ${p.add(body.carrier)}`);
      if (body.trackingNo !== undefined) sets.push(`tracking_no = ${p.add(body.trackingNo)}`);
      if (body.notes !== undefined) sets.push(`notes = ${p.add(body.notes)}`);
      if (sets.length) await tx.query(`UPDATE sls_deliveries SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await slsAudit(tx, scope, 'sls_delivery', id, 'updated', { fields: Object.keys(body) }, delivery.number);
      return this.loadDelivery(tx, scope, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries);
      const delivery = await this.lock(tx, workspaceId, id);
      if (delivery.status !== 'draft') throw new ConflictError('SLS_DELIVERY_STATE', 'Only a delivery that has not shipped can be cancelled');
      await tx.query(`UPDATE sls_deliveries SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      if (delivery.waveId) {
        await tx.query(`UPDATE sls_pick_tasks SET status = 'cancelled' WHERE delivery_id = $1 AND status IN ('open','picked','short')`, [id]);
        await refreshWaveStatus(tx, delivery.waveId);
      }
      await slsAudit(tx, scope, 'sls_delivery', id, 'cancelled', {}, delivery.number);
      return this.loadDelivery(tx, scope, id);
    });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<DeliveryRow> {
    const rows = await tx.query<DeliveryRow>(
      `SELECT d.id, d.number, d.status, d.order_id AS "orderId", o.number AS "orderNumber", d.warehouse_id AS "warehouseId",
              d.wave_id AS "waveId", d.stage
         FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id
        WHERE d.id = $1 AND d.workspace_id = $2 FOR UPDATE OF d`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Delivery', id);
    return rows[0];
  }
}
