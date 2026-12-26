import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import { ZONE_TREE } from '../../supply/zones.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import type { Actor } from '../../types/actor.js';
import { SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import type { SalesStock } from '../stock.js';
import { refreshWaveStatus } from '../wave-status.js';
import { type FulfillmentService } from './fulfillment.service.js';
import { STOCK_LINE_SQL } from './orders.service.js';

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max).nullable().optional();
const dim = z.coerce.number().min(0).max(1e6).nullable().optional();
const OUTBOUND_PREFIXES = { sls_wave: 'WV', sls_package: 'PKG' };

export const waveListQuery = z.object({
  status: z.enum(['active', 'released', 'picking', 'picked', 'completed', 'cancelled', 'all']).optional(),
  warehouseId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const waveCandidatesQuery = z.object({ warehouseId: uuid });
export const waveBody = z.object({
  warehouseId: uuid,
  deliveryIds: z.array(uuid).max(200).default([]),
  orderIds: z.array(uuid).max(200).default([]),
  name: text(120),
  notes: text(2000),
  carrier: text(120),
  assignedTo: uuid.nullable().optional(),
}).refine((b) => b.deliveryIds.length + b.orderIds.length > 0, { message: 'Pick at least one order or delivery', path: ['orderIds'] });
export const zoneClaimBody = z.object({
  zoneId: uuid.nullable(),
  userId: uuid.optional(),
  release: z.boolean().default(false),
});
export const pickBody = z.object({
  picks: z.array(z.object({
    taskId: uuid,
    pickedQty: z.coerce.number().min(0).max(1e9),
    shortReason: text(500),
  })).min(1).max(500),
});
export const packBody = z.object({
  carrier: text(120),
  trackingNo: text(120),
  packages: z.array(z.object({
    packageType: text(60),
    weightKg: dim,
    lengthCm: dim,
    widthCm: dim,
    heightCm: dim,
    trackingNo: text(120),
    lines: z.array(z.object({ deliveryLineId: uuid, quantity: z.coerce.number().positive().max(1e9) })).min(1).max(300),
  })).min(1).max(100),
});
export const waveCancelBody = z.object({ reason: z.string().trim().min(3).max(1000) });

type WaveRow = { id: string; number: string; status: string; warehouseId: string };
type PlanLine = { deliveryId: string; deliveryNumber: string; deliveryLineId: string; orderLineId: string; orderId: string; orderNumber: string;
  itemId: string; sku: string; quantity: number; trackSerial: boolean };
type Task = { id: string; deliveryId: string; deliveryLineId: string; orderLineId: string; itemId: string; locationId: string | null; batchId: string | null;
  reservationId: string; quantity: number; sortKey: string };

/** What a reservation can still give a new pick: open quantity less what live pick tasks already claim from it. */
const UNCLAIMED_SQL = `(r.quantity - r.fulfilled_qty - r.released_qty
  - coalesce((SELECT sum(CASE WHEN t.status = 'open' THEN t.quantity ELSE t.picked_qty END) FROM sls_pick_tasks t
               WHERE t.reservation_id = r.id AND t.status IN ('open','picked','short')), 0))::float`;

/**
 * Warehouse outbound for sales deliveries. A wave batches draft deliveries of one warehouse; releasing it
 * holds stock for every line (the order's reservations first, then free stock in pickable bins, earliest
 * expiry first) and lays out pick tasks in bin order. Pickers confirm what they found; a short pick drops
 * the missing quantity back to backorder and frees the phantom reservation. Picked deliveries are packed
 * into packages and shipped through the normal goods issue, which consumes exactly the picked bins.
 */
export class OutboundService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly stock: SalesStock,
    private readonly fulfillment: FulfillmentService,
  ) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, level: number) {
    const scope = await this.access.scope(tx, actor, workspaceId, S.deliveries, [S.deliveries]);
    this.access.require(scope, S.deliveries, level);
    return scope;
  }

  // =============================== Wave planning ===============================

  /** Orders with stock still to ship and draft deliveries not yet in a wave, most urgent first. */
  async candidates(actor: Actor, workspaceId: string, query: z.infer<typeof waveCandidatesQuery>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, AccessLevel.READ);
      const deliveries = await tx.query(
        `SELECT d.id, d.number, d.order_id AS "orderId", o.number AS "orderNumber", c.name AS "customerName", o.priority,
                o.requested_date::text AS "requestedDate", d.ship_date::text AS "shipDate", d.carrier,
                (SELECT count(*)::int FROM sls_delivery_lines dl WHERE dl.delivery_id = d.id) AS "lineCount",
                (SELECT coalesce(sum(dl.quantity), 0)::float FROM sls_delivery_lines dl WHERE dl.delivery_id = d.id) AS quantity,
                d.created_at AS "createdAt"
           FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id JOIN crm_companies c ON c.id = o.company_id
          WHERE d.workspace_id = $1 AND d.warehouse_id = $2 AND d.status = 'draft' AND d.wave_id IS NULL AND NOT d.drop_ship AND o.status = 'confirmed'
          ORDER BY o.priority DESC, o.requested_date NULLS LAST, d.created_at
          LIMIT 200`,
        [workspaceId, query.warehouseId],
      );
      const orders = await tx.query(
        `WITH open AS (
           SELECT l.order_id, l.id, (l.quantity - l.delivered_qty - coalesce((SELECT sum(dl.quantity) FROM sls_delivery_lines dl JOIN sls_deliveries d ON d.id = dl.delivery_id
                                                                             WHERE dl.order_line_id = l.id AND d.status = 'draft'), 0))::float AS open
             FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
            WHERE o.workspace_id = $1 AND o.warehouse_id = $2 AND o.status = 'confirmed' AND ${STOCK_LINE_SQL('l')})
         SELECT o.id, o.number, c.name AS "customerName", o.priority, o.requested_date::text AS "requestedDate", o.order_date::text AS "orderDate",
                count(*) FILTER (WHERE x.open > 0)::int AS "openLines", sum(greatest(x.open, 0))::float AS "openQty",
                coalesce((SELECT sum(r.quantity - r.fulfilled_qty - r.released_qty) FROM scm_reservations r
                           WHERE r.source_type = 'sales_order' AND r.source_id IN (SELECT id FROM open WHERE order_id = o.id)
                             AND r.status IN ('active','partially_fulfilled')), 0)::float AS "reservedQty"
           FROM open x JOIN sls_orders o ON o.id = x.order_id JOIN crm_companies c ON c.id = o.company_id
          GROUP BY o.id, c.name
         HAVING sum(greatest(x.open, 0)) > 0
          ORDER BY o.priority DESC, o.requested_date NULLS LAST, o.order_date
          LIMIT 200`,
        [workspaceId, query.warehouseId],
      );
      return { deliveries, orders };
    });
  }

  async createWave(actor: Actor, workspaceId: string, body: z.infer<typeof waveBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const [wh] = await tx.query<{ id: string; name: string }>(`SELECT id, name FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.warehouseId, workspaceId]);
      if (!wh) throw new ValidationError({ warehouseId: 'Not found in this workspace' });
      if (body.assignedTo) {
        const ok = await tx.query(`SELECT 1 FROM core_members WHERE user_id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.assignedTo, workspaceId]);
        if (!ok.length) throw new ValidationError({ assignedTo: 'Not a member of this workspace' });
      }

      const deliveryIds = [...new Set(body.deliveryIds)];
      for (const orderId of new Set(body.orderIds)) {
        const [o] = await tx.query<{ number: string; warehouseId: string }>(`SELECT number, warehouse_id AS "warehouseId" FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [orderId, workspaceId]);
        if (!o) throw new ValidationError({ orderIds: 'An order was not found in this workspace' });
        if (o.warehouseId !== body.warehouseId) throw new ValidationError({ orderIds: `${o.number} ships from another warehouse` });
        deliveryIds.push(await this.fulfillment.createInTx(tx, scope, { orderId, ship: false, carrier: body.carrier ?? null }));
      }

      const heads = await tx.query<{ id: string; number: string; status: string; waveId: string | null; warehouseId: string; dropShip: boolean; orderStatus: string }>(
        `SELECT d.id, d.number, d.status, d.wave_id AS "waveId", d.warehouse_id AS "warehouseId", d.drop_ship AS "dropShip", o.status AS "orderStatus"
           FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id
          WHERE d.id = ANY($1::uuid[]) AND d.workspace_id = $2 ORDER BY d.number FOR UPDATE OF d`,
        [deliveryIds, workspaceId],
      );
      if (heads.length !== deliveryIds.length) throw new ValidationError({ deliveryIds: 'A delivery was not found in this workspace' });
      for (const d of heads) {
        if (d.status !== 'draft') throw new ConflictError('SLS_DELIVERY_STATE', `${d.number} is already ${d.status}`);
        if (d.waveId) throw new ConflictError('SLS_DELIVERY_WAVED', `${d.number} is already in a wave`);
        if (d.dropShip) throw new ConflictError('SLS_DELIVERY_STATE', `${d.number} is shipped by the vendor`);
        if (d.warehouseId !== body.warehouseId) throw new ValidationError({ deliveryIds: `${d.number} ships from another warehouse` });
        if (d.orderStatus !== 'confirmed') throw new ConflictError('SLS_ORDER_STATE', `The order for ${d.number} is ${d.orderStatus}`);
      }

      const lines = await tx.query<PlanLine>(
        `SELECT d.id AS "deliveryId", d.number AS "deliveryNumber", dl.id AS "deliveryLineId", dl.order_line_id AS "orderLineId",
                o.id AS "orderId", o.number AS "orderNumber", dl.item_id AS "itemId", i.sku, dl.quantity::float AS quantity, i.track_serial AS "trackSerial"
           FROM sls_delivery_lines dl JOIN sls_deliveries d ON d.id = dl.delivery_id JOIN sls_orders o ON o.id = d.order_id JOIN scm_items i ON i.id = dl.item_id
          WHERE dl.delivery_id = ANY($1::uuid[]) ORDER BY d.number, dl.id`,
        [deliveryIds],
      );
      const serial = lines.find((l) => l.trackSerial);
      if (serial) throw new ValidationError({ deliveryIds: `${serial.sku} on ${serial.deliveryNumber} is serial-tracked; ship it through Supply → Pick & issue so serial numbers are recorded` });

      const tasks: Task[] = [];
      const shortages: { delivery: string; sku: string; needed: number; available: number }[] = [];
      for (const line of lines) {
        let held = await this.unclaimed(tx, line.orderLineId);
        const have = held.reduce((s, r) => s + r.free, 0);
        if (have + 1e-9 < line.quantity) {
          await this.stock.reserve(tx, scope, { id: line.orderId, number: line.orderNumber, warehouseId: body.warehouseId },
            [{ lineId: line.orderLineId, itemId: line.itemId, quantity: qty(line.quantity - have) }]);
          held = await this.unclaimed(tx, line.orderLineId);
        }
        let left = line.quantity;
        for (const r of held) {
          if (left <= 1e-9) break;
          const take = qty(Math.min(left, r.free));
          if (take <= 0) continue;
          tasks.push({ id: randomUUID(), deliveryId: line.deliveryId, deliveryLineId: line.deliveryLineId, orderLineId: line.orderLineId, itemId: line.itemId,
            locationId: r.locationId, batchId: r.batchId, reservationId: r.id, quantity: take, sortKey: `${r.locationCode ?? '\uffff'}|${line.sku}|${line.deliveryNumber}` });
          left = qty(left - take);
        }
        if (left > 1e-9) shortages.push({ delivery: line.deliveryNumber, sku: line.sku, needed: line.quantity, available: qty(line.quantity - left) });
      }
      if (shortages.length) {
        const first = shortages[0]!;
        throw new ConflictError('SLS_WAVE_SHORT',
          `Not enough stock ready to pick: ${first.sku} on ${first.delivery} needs ${first.needed}, ${first.available} available${shortages.length > 1 ? ` (and ${shortages.length - 1} more line(s))` : ''}. Reduce those deliveries or leave them out.`,
          { shortages });
      }

      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_wave', { ...OUTBOUND_PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO sls_waves (id, organization_id, workspace_id, number, warehouse_id, name, notes, carrier, assigned_to, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, scope.organizationId, workspaceId, number, body.warehouseId, body.name ?? null, body.notes ?? null, body.carrier ?? null, body.assignedTo ?? null, scope.userId],
      );
      tasks.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
      for (const [i, t] of tasks.entries()) {
        await tx.query(
          `INSERT INTO sls_pick_tasks (id, workspace_id, wave_id, delivery_id, delivery_line_id, order_line_id, item_id, location_id, batch_id, reservation_id, seq, quantity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [t.id, workspaceId, id, t.deliveryId, t.deliveryLineId, t.orderLineId, t.itemId, t.locationId, t.batchId, t.reservationId, i + 1, t.quantity],
        );
      }
      await tx.query(`UPDATE sls_deliveries SET wave_id = $2, stage = 'picking', carrier = coalesce(carrier, $3), updated_at = now() WHERE id = ANY($1::uuid[])`,
        [deliveryIds, id, body.carrier ?? null]);
      for (const d of heads) await slsAudit(tx, scope, 'sls_delivery', d.id, 'waved', { wave: number }, d.number);
      await slsAudit(tx, scope, 'sls_wave', id, 'released', { warehouse: wh.name, deliveries: heads.length, tasks: tasks.length }, number);
      return this.load(tx, scope, id);
    });
  }

  private unclaimed(tx: SqlExecutor, orderLineId: string) {
    return tx.query<{ id: string; locationId: string | null; locationCode: string | null; batchId: string | null; free: number }>(
      `SELECT r.id, r.location_id AS "locationId", l.full_code AS "locationCode", r.batch_id AS "batchId", ${UNCLAIMED_SQL} AS free
         FROM scm_reservations r LEFT JOIN scm_locations l ON l.id = r.location_id LEFT JOIN scm_batches b ON b.id = r.batch_id
        WHERE r.source_type = 'sales_order' AND r.source_id = $1 AND r.status IN ('active','partially_fulfilled')
          AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)
        ORDER BY b.expiry_date NULLS LAST, r.created_at, r.id
        FOR UPDATE OF r`,
      [orderLineId],
    ).then((rows) => rows.filter((r) => r.free > 1e-9));
  }

  // =============================== Reading ===============================

  async waves(actor: Actor, workspaceId: string, query: z.infer<typeof waveListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.READ);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['w.workspace_id = $1'];
      const status = query.status ?? 'active';
      if (status === 'active') where.push(`w.status IN ('released','picking','picked')`);
      else if (status !== 'all') where.push(`w.status = ${p.add(status)}`);
      if (query.warehouseId) where.push(`w.warehouse_id = ${p.add(query.warehouseId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(w.number ILIKE ${t} OR w.name ILIKE ${t} OR EXISTS (SELECT 1 FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id
                      WHERE d.wave_id = w.id AND (d.number ILIKE ${t} OR o.number ILIKE ${t})))`);
      }
      const filter = where.join(' AND ');
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM sls_waves w WHERE ${filter}`, p.values);
      const items = await tx.query(
        `SELECT w.id, w.number, w.name, w.status, w.warehouse_id AS "warehouseId", wh.name AS "warehouseName", w.carrier,
                nullif(trim(concat_ws(' ', au.first_name, au.last_name)), '') AS "assigneeName", w.created_at AS "createdAt", w.completed_at AS "completedAt",
                (SELECT count(*)::int FROM sls_deliveries d WHERE d.wave_id = w.id) AS deliveries,
                (SELECT count(*)::int FROM sls_deliveries d WHERE d.wave_id = w.id AND d.status = 'shipped') AS shipped,
                (SELECT count(*)::int FROM sls_deliveries d WHERE d.wave_id = w.id AND d.status = 'draft' AND d.stage = 'packed') AS packed,
                (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status <> 'cancelled') AS tasks,
                (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status IN ('picked','short','done')) AS "tasksDone",
                (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status IN ('short','done') AND t.picked_qty < t.quantity) AS shorts
           FROM sls_waves w JOIN scm_warehouses wh ON wh.id = w.warehouse_id LEFT JOIN core_users au ON au.id = w.assigned_to
          WHERE ${filter}
          ORDER BY CASE w.status WHEN 'picking' THEN 0 WHEN 'released' THEN 1 WHEN 'picked' THEN 2 ELSE 3 END, w.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [stats] = await tx.query(
        `SELECT count(*) FILTER (WHERE status IN ('released','picking'))::int AS picking, count(*) FILTER (WHERE status = 'picked')::int AS picked,
                (SELECT count(*)::int FROM sls_deliveries d WHERE d.workspace_id = $1 AND d.status = 'draft' AND d.stage = 'packed') AS "readyToShip",
                (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.workspace_id = $1 AND t.status = 'open') AS "openTasks"
           FROM sls_waves WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...paged(items, count?.n ?? 0, page), stats, canWrite: this.access.can(scope, S.deliveries, AccessLevel.WRITE) };
    });
  }

  async wave(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => this.load(tx, await this.scope(tx, actor, workspaceId, AccessLevel.READ), id));
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [wave] = await tx.query<Record<string, unknown>>(
      `SELECT w.id, w.number, w.name, w.status, w.notes, w.carrier, w.warehouse_id AS "warehouseId", wh.name AS "warehouseName",
              w.assigned_to AS "assignedTo", nullif(trim(concat_ws(' ', au.first_name, au.last_name)), '') AS "assigneeName",
              nullif(trim(concat_ws(' ', cu.first_name, cu.last_name)), '') AS "createdByName", w.created_at AS "createdAt",
              w.picked_at AS "pickedAt", w.completed_at AS "completedAt", w.cancelled_at AS "cancelledAt", w.cancel_reason AS "cancelReason"
         FROM sls_waves w JOIN scm_warehouses wh ON wh.id = w.warehouse_id
         LEFT JOIN core_users au ON au.id = w.assigned_to LEFT JOIN core_users cu ON cu.id = w.created_by
        WHERE w.id = $1 AND w.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!wave) throw new NotFoundError('Wave', id);
    const deliveries = await tx.query(
      `SELECT d.id, d.number, d.status, d.stage, d.order_id AS "orderId", o.number AS "orderNumber", c.name AS "customerName", o.priority,
              o.ship_to AS "shipTo", d.carrier, d.tracking_no AS "trackingNo", d.shipped_at AS "shippedAt",
              (SELECT count(*)::int FROM sls_packages p WHERE p.delivery_id = d.id) AS packages,
              coalesce((SELECT json_agg(json_build_object('id', dl.id, 'itemId', dl.item_id, 'sku', i.sku, 'itemName', i.name, 'uom', u.code, 'quantity', dl.quantity::float) ORDER BY i.sku)
                          FROM sls_delivery_lines dl JOIN scm_items i ON i.id = dl.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
                         WHERE dl.delivery_id = d.id), '[]') AS lines
         FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id JOIN crm_companies c ON c.id = o.company_id
        WHERE d.wave_id = $1 ORDER BY o.priority DESC, d.number`,
      [id],
    );
    const tasks = await tx.query<{ status: string; quantity: number; pickedQty: number; zoneId: string | null; zoneCode: string | null; zoneName: string | null; assignedTo: string | null; assigneeName: string | null }>(
      `WITH RECURSIVE ${ZONE_TREE}
       SELECT t.id, t.seq, t.status, t.delivery_id AS "deliveryId", d.number AS "deliveryNumber", t.delivery_line_id AS "deliveryLineId",
              t.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, t.location_id AS "locationId", l.full_code AS "locationCode",
              t.batch_id AS "batchId", b.batch_no AS "batchNo", b.expiry_date::text AS "expiryDate",
              t.quantity::float AS quantity, t.picked_qty::float AS "pickedQty", t.short_reason AS "shortReason",
              nullif(trim(concat_ws(' ', pu.first_name, pu.last_name)), '') AS "pickedByName", t.picked_at AS "pickedAt",
              zt.zone AS "zoneId", z.full_code AS "zoneCode", z.name AS "zoneName",
              t.assigned_to AS "assignedTo", nullif(trim(concat_ws(' ', au.first_name, au.last_name)), '') AS "assigneeName"
         FROM sls_pick_tasks t JOIN sls_deliveries d ON d.id = t.delivery_id JOIN scm_items i ON i.id = t.item_id
         LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_locations l ON l.id = t.location_id
         LEFT JOIN scm_batches b ON b.id = t.batch_id LEFT JOIN core_users pu ON pu.id = t.picked_by
         LEFT JOIN zt ON zt.loc = t.location_id LEFT JOIN scm_locations z ON z.id = zt.zone
         LEFT JOIN core_users au ON au.id = t.assigned_to
        WHERE t.wave_id = $2 ORDER BY t.seq`,
      [scope.workspaceId, id],
    );
    const live = tasks.filter((t) => t.status !== 'cancelled');
    const zones = new Map<string, { zoneId: string | null; zoneCode: string | null; zoneName: string | null; tasks: number; open: number; pickers: string[] }>();
    for (const t of live) {
      const key = t.zoneId ?? 'none';
      const z = zones.get(key) ?? { zoneId: t.zoneId, zoneCode: t.zoneCode, zoneName: t.zoneName, tasks: 0, open: 0, pickers: [] };
      z.tasks += 1;
      if (t.status === 'open') z.open += 1;
      if (t.status === 'open' && t.assigneeName && !z.pickers.includes(t.assigneeName)) z.pickers.push(t.assigneeName);
      zones.set(key, z);
    }
    return {
      ...wave,
      deliveries,
      tasks,
      zones: [...zones.values()].sort((a, b) => (a.zoneCode ?? '\uffff').localeCompare(b.zoneCode ?? '\uffff')),
      progress: {
        tasks: live.length,
        done: live.filter((t) => t.status !== 'open').length,
        units: qty(live.reduce((s, t) => s + t.quantity, 0)),
        picked: qty(live.reduce((s, t) => s + (t.status === 'open' ? 0 : t.pickedQty), 0)),
        short: qty(live.reduce((s, t) => s + (t.status === 'open' ? 0 : t.quantity - t.pickedQty), 0)),
      },
      me: scope.userId,
      canWrite: this.access.can(scope, S.deliveries, AccessLevel.WRITE),
      canUpdate: this.access.can(scope, S.deliveries, AccessLevel.UPDATE),
    };
  }

  // =============================== Picking ===============================

  /**
   * Zone picking: a picker claims every unclaimed open pick of the wave in one zone (`zoneId: null` = bins outside
   * any zone), or releases their own. Supervisors may assign a zone to someone else.
   */
  async claimZone(actor: Actor, workspaceId: string, waveId: string, body: z.infer<typeof zoneClaimBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const wave = await this.lockWave(tx, workspaceId, waveId);
      if (!['released', 'picking'].includes(wave.status)) throw new ConflictError('SLS_WAVE_STATE', `${wave.number} is ${wave.status}`);
      const supervisor = this.access.can(scope, S.deliveries, AccessLevel.UPDATE);
      const picker = body.userId ?? scope.userId;
      if (picker !== scope.userId && !supervisor) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Only a supervisor can assign picks to someone else');
      if (picker !== scope.userId) {
        const [m] = await tx.query(`SELECT 1 AS x FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, picker]);
        if (!m) throw new ValidationError({ userId: 'Choose a member of this workspace' });
      }
      const inZone = `(SELECT t2.id FROM sls_pick_tasks t2 LEFT JOIN zt ON zt.loc = t2.location_id
                        WHERE t2.wave_id = $2 AND t2.status = 'open' AND zt.zone IS NOT DISTINCT FROM $3::uuid)`;
      const rows = body.release
        ? await tx.query<{ id: string }>(
          `WITH RECURSIVE ${ZONE_TREE}
           UPDATE sls_pick_tasks SET assigned_to = NULL, assigned_at = NULL
            WHERE id IN ${inZone} AND (assigned_to = $4 OR $5::boolean) RETURNING id`,
          [workspaceId, waveId, body.zoneId, picker, supervisor && body.userId === undefined],
        )
        : await tx.query<{ id: string }>(
          `WITH RECURSIVE ${ZONE_TREE}
           UPDATE sls_pick_tasks SET assigned_to = $4, assigned_at = now()
            WHERE id IN ${inZone} AND (assigned_to IS NULL OR $5::boolean) RETURNING id`,
          [workspaceId, waveId, body.zoneId, picker, supervisor && body.userId !== undefined],
        );
      if (!rows.length && !body.release) throw new ConflictError('SLS_ZONE_TAKEN', 'There are no unclaimed open picks in that zone');
      await slsAudit(tx, scope, 'sls_wave', waveId, body.release ? 'zone_released' : 'zone_claimed', { zoneId: body.zoneId, picker, tasks: rows.length }, wave.number);
      return this.load(tx, scope, waveId);
    });
  }

  async confirmPicks(actor: Actor, workspaceId: string, waveId: string, body: z.infer<typeof pickBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const wave = await this.lockWave(tx, workspaceId, waveId);
      if (!['released', 'picking', 'picked'].includes(wave.status)) throw new ConflictError('SLS_WAVE_STATE', `${wave.number} is ${wave.status}`);
      const ids = body.picks.map((p) => p.taskId);
      if (new Set(ids).size !== ids.length) throw new ValidationError({ picks: 'Each task can be confirmed once' });
      const rows = await tx.query<{ id: string; status: string; quantity: number; reservationId: string; sku: string; locationCode: string | null; deliveryId: string; assignedTo: string | null }>(
        `SELECT t.id, t.status, t.quantity::float AS quantity, t.reservation_id AS "reservationId", i.sku, l.full_code AS "locationCode", t.delivery_id AS "deliveryId",
                t.assigned_to AS "assignedTo"
           FROM sls_pick_tasks t JOIN scm_items i ON i.id = t.item_id LEFT JOIN scm_locations l ON l.id = t.location_id
          WHERE t.id = ANY($1::uuid[]) AND t.wave_id = $2 FOR UPDATE OF t`,
        [ids, waveId],
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      const touched = new Set<string>();
      const shorts: { sku: string; bin: string | null; short: number; reason: string }[] = [];
      for (const [i, pick] of body.picks.entries()) {
        const task = byId.get(pick.taskId);
        if (!task) throw new ValidationError({ [`picks.${i}.taskId`]: 'Not a task of this wave' });
        if (task.status !== 'open') throw new ConflictError('SLS_PICK_STATE', `${task.sku}${task.locationCode ? ` at ${task.locationCode}` : ''} is already ${task.status}`);
        if (task.assignedTo && task.assignedTo !== scope.userId && !this.access.can(scope, S.deliveries, AccessLevel.UPDATE)) {
          throw new AuthorizationError('SLS_PICK_CLAIMED', `${task.sku}${task.locationCode ? ` at ${task.locationCode}` : ''} is claimed by another picker`);
        }
        const picked = qty(pick.pickedQty);
        if (picked > task.quantity + 1e-9) throw new ValidationError({ [`picks.${i}.pickedQty`]: `Only ${task.quantity} of ${task.sku} was planned from this bin` });
        const short = qty(task.quantity - picked);
        if (short > 0 && !(pick.shortReason && pick.shortReason.length >= 3)) {
          throw new ValidationError({ [`picks.${i}.shortReason`]: `Say why ${short} of ${task.sku} could not be picked` });
        }
        await tx.query(
          `UPDATE sls_pick_tasks SET picked_qty = $2, status = $3, short_reason = $4, picked_by = $5, picked_at = now() WHERE id = $1`,
          [task.id, picked, short > 0 ? 'short' : 'picked', short > 0 ? pick.shortReason : null, scope.userId],
        );
        if (short > 0) {
          await this.stock.releasePart(tx, scope, task.reservationId, short, `Short pick on ${wave.number}: ${pick.shortReason}`);
          shorts.push({ sku: task.sku, bin: task.locationCode, short, reason: pick.shortReason! });
        }
        touched.add(task.deliveryId);
      }
      for (const deliveryId of touched) await this.settleDelivery(tx, scope, deliveryId, wave.number);
      await refreshWaveStatus(tx, waveId);
      await slsAudit(tx, scope, 'sls_wave', waveId, 'picked', { tasks: body.picks.length, shorts }, wave.number);
      return this.load(tx, scope, waveId);
    });
  }

  /** Once nothing is left to pick on a delivery, trims its lines to what was picked; a delivery with nothing picked is cancelled. */
  private async settleDelivery(tx: SqlExecutor, scope: SupplyScope, deliveryId: string, waveNumber: string) {
    const [open] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM sls_pick_tasks WHERE delivery_id = $1 AND status = 'open'`, [deliveryId]);
    if ((open?.n ?? 0) > 0) return;
    const lines = await tx.query<{ id: string; sku: string; quantity: number; picked: number }>(
      `SELECT dl.id, i.sku, dl.quantity::float AS quantity,
              coalesce((SELECT sum(t.picked_qty) FROM sls_pick_tasks t WHERE t.delivery_line_id = dl.id AND t.status IN ('picked','short')), 0)::float AS picked
         FROM sls_delivery_lines dl JOIN scm_items i ON i.id = dl.item_id WHERE dl.delivery_id = $1 FOR UPDATE OF dl`,
      [deliveryId],
    );
    const trimmed: { sku: string; planned: number; picked: number }[] = [];
    for (const l of lines) {
      if (l.picked + 1e-9 >= l.quantity) continue;
      trimmed.push({ sku: l.sku, planned: l.quantity, picked: l.picked });
      if (l.picked <= 0) await tx.query(`DELETE FROM sls_delivery_lines WHERE id = $1`, [l.id]);
      else await tx.query(`UPDATE sls_delivery_lines SET quantity = $2 WHERE id = $1`, [l.id, qty(l.picked)]);
    }
    const [d] = await tx.query<{ number: string }>(`SELECT number FROM sls_deliveries WHERE id = $1`, [deliveryId]);
    if (trimmed.length) await slsAudit(tx, scope, 'sls_delivery', deliveryId, 'short_picked', { wave: waveNumber, lines: trimmed }, d?.number ?? null);
    const [left] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM sls_delivery_lines WHERE delivery_id = $1`, [deliveryId]);
    if ((left?.n ?? 0) === 0) {
      await tx.query(`UPDATE sls_deliveries SET status = 'cancelled', updated_at = now() WHERE id = $1`, [deliveryId]);
      await slsAudit(tx, scope, 'sls_delivery', deliveryId, 'cancelled', { reason: `Nothing could be picked on ${waveNumber}` }, d?.number ?? null);
    } else {
      await tx.query(`UPDATE sls_deliveries SET stage = 'picked', updated_at = now() WHERE id = $1`, [deliveryId]);
    }
  }

  // =============================== Packing ===============================

  async pack(actor: Actor, workspaceId: string, deliveryId: string, body: z.infer<typeof packBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const d = await this.lockDelivery(tx, workspaceId, deliveryId);
      if (!d.waveId) throw new ConflictError('SLS_DELIVERY_STAGE', `${d.number} is not in a wave; ship it directly`);
      if (d.stage !== 'picked') throw new ConflictError('SLS_DELIVERY_STAGE', d.stage === 'packed' ? `${d.number} is already packed` : `Finish picking ${d.number} first`);
      const lines = await tx.query<{ id: string; sku: string; quantity: number }>(
        `SELECT dl.id, i.sku, dl.quantity::float AS quantity FROM sls_delivery_lines dl JOIN scm_items i ON i.id = dl.item_id WHERE dl.delivery_id = $1`, [deliveryId]);
      const byId = new Map(lines.map((l) => [l.id, l]));
      const packed = new Map<string, number>();
      for (const [i, pkg] of body.packages.entries()) {
        for (const [j, line] of pkg.lines.entries()) {
          if (!byId.has(line.deliveryLineId)) throw new ValidationError({ [`packages.${i}.lines.${j}.deliveryLineId`]: 'Not a line of this delivery' });
          packed.set(line.deliveryLineId, qty((packed.get(line.deliveryLineId) ?? 0) + line.quantity));
        }
      }
      for (const l of lines) {
        const got = packed.get(l.id) ?? 0;
        if (Math.abs(got - l.quantity) > 1e-9) {
          throw new ValidationError({ packages: `${l.sku}: ${l.quantity} picked but ${got} packed. Every picked unit must go into a package` });
        }
      }
      const created: string[] = [];
      for (const pkg of body.packages) {
        const id = randomUUID();
        const number = await nextNumber(tx, scope.organizationId, 'sls_package', { ...OUTBOUND_PREFIXES, ...scope.settings.prefixes });
        await tx.query(
          `INSERT INTO sls_packages (id, workspace_id, delivery_id, number, package_type, weight_kg, length_cm, width_cm, height_cm, tracking_no, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [id, workspaceId, deliveryId, number, pkg.packageType ?? null, pkg.weightKg ?? null, pkg.lengthCm ?? null, pkg.widthCm ?? null, pkg.heightCm ?? null,
            pkg.trackingNo ?? null, scope.userId],
        );
        for (const line of pkg.lines) {
          await tx.query(`INSERT INTO sls_package_lines (id, package_id, delivery_line_id, quantity) VALUES ($1,$2,$3,$4)`, [randomUUID(), id, line.deliveryLineId, qty(line.quantity)]);
        }
        created.push(number);
      }
      const tracking = body.trackingNo ?? body.packages.find((p) => p.trackingNo)?.trackingNo ?? null;
      await tx.query(
        `UPDATE sls_deliveries SET stage = 'packed', carrier = coalesce($2, carrier), tracking_no = coalesce($3, tracking_no), updated_at = now() WHERE id = $1`,
        [deliveryId, body.carrier ?? null, tracking],
      );
      const totalKg = body.packages.reduce((s, p) => s + (p.weightKg ?? 0), 0);
      await slsAudit(tx, scope, 'sls_delivery', deliveryId, 'packed', { packages: created, weightKg: totalKg || null }, d.number);
      return { id: deliveryId, number: d.number, stage: 'packed', packages: created };
    });
  }

  /** Removes the packages of a packed delivery that has not shipped, so it can be packed again. */
  async unpack(actor: Actor, workspaceId: string, deliveryId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const d = await this.lockDelivery(tx, workspaceId, deliveryId);
      if (d.stage !== 'packed') throw new ConflictError('SLS_DELIVERY_STAGE', `${d.number} is not packed`);
      await tx.query(`DELETE FROM sls_packages WHERE delivery_id = $1`, [deliveryId]);
      await tx.query(`UPDATE sls_deliveries SET stage = 'picked', updated_at = now() WHERE id = $1`, [deliveryId]);
      await slsAudit(tx, scope, 'sls_delivery', deliveryId, 'unpacked', {}, d.number);
      return { id: deliveryId, number: d.number, stage: 'picked' };
    });
  }

  // =============================== Cancel ===============================

  /** Stops a wave: unshipped deliveries leave it as plain drafts (stock stays reserved for their orders); shipped ones are untouched. */
  async cancelWave(actor: Actor, workspaceId: string, waveId: string, reason: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.UPDATE);
      const wave = await this.lockWave(tx, workspaceId, waveId);
      if (['completed', 'cancelled'].includes(wave.status)) throw new ConflictError('SLS_WAVE_STATE', `${wave.number} is already ${wave.status}`);
      const drafts = await tx.query<{ id: string; number: string }>(
        `SELECT id, number FROM sls_deliveries WHERE wave_id = $1 AND status = 'draft' ORDER BY number FOR UPDATE`, [waveId]);
      const draftIds = drafts.map((d) => d.id);
      await tx.query(`UPDATE sls_pick_tasks SET status = 'cancelled' WHERE wave_id = $1 AND delivery_id = ANY($2::uuid[]) AND status IN ('open','picked','short')`, [waveId, draftIds]);
      await tx.query(`DELETE FROM sls_packages WHERE delivery_id = ANY($1::uuid[])`, [draftIds]);
      await tx.query(`UPDATE sls_deliveries SET wave_id = NULL, stage = 'open', updated_at = now() WHERE id = ANY($1::uuid[])`, [draftIds]);
      for (const d of drafts) await slsAudit(tx, scope, 'sls_delivery', d.id, 'unwaved', { wave: wave.number, reason }, d.number);
      await tx.query(`UPDATE sls_waves SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, updated_at = now() WHERE id = $1`, [waveId, reason]);
      await slsAudit(tx, scope, 'sls_wave', waveId, 'cancelled', { reason, released: drafts.map((d) => d.number) }, wave.number);
      return this.load(tx, scope, waveId);
    });
  }

  private async lockWave(tx: SqlExecutor, workspaceId: string, id: string): Promise<WaveRow> {
    const [w] = await tx.query<WaveRow>(
      `SELECT id, number, status, warehouse_id AS "warehouseId" FROM sls_waves WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
    if (!w) throw new NotFoundError('Wave', id);
    return w;
  }

  private async lockDelivery(tx: SqlExecutor, workspaceId: string, id: string) {
    const [d] = await tx.query<{ id: string; number: string; status: string; stage: string; waveId: string | null }>(
      `SELECT id, number, status, stage, wave_id AS "waveId" FROM sls_deliveries WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
    if (!d) throw new NotFoundError('Delivery', id);
    if (d.status !== 'draft') throw new ConflictError('SLS_DELIVERY_STATE', `${d.number} is ${d.status}`);
    return d;
  }
}
