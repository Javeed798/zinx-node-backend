import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { SupplyScope } from '../supply/access.js';
import { nextNumber, qty } from '../supply/common.js';
import type { Movement, PostContext, StockLedger } from '../supply/ledger.js';
import { DELIVERY_SOURCE, PICKABLE_SQL, RESERVATION_SOURCE } from './common.js';

type Need = { lineId: string; itemId: string; quantity: number };
type OpenReservation = { id: string; lineId: string; itemId: string; warehouseId: string; locationId: string | null; batchId: string | null; open: number; number: string };
export type ShipLine = { deliveryLineId: string; orderLineId: string; itemId: string; sku: string; quantity: number };
export type PickedStock = { deliveryLineId: string; reservationId: string; itemId: string; sku: string; locationId: string | null; batchId: string | null; quantity: number };

export function postContext(scope: SupplyScope): PostContext {
  return { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, settings: scope.settings };
}

/**
 * Stock side of order-to-cash on top of the Supply ledger: reservations held per sales order line
 * (`scm_reservations.source_type = 'sales_order'`, `source_id` = line id) and goods issue on delivery.
 */
export class SalesStock {
  constructor(private readonly ledger: StockLedger) {}

  /** Quantity still held per order line. */
  async reserved(tx: SqlExecutor, lineIds: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (lineIds.length === 0) return out;
    const rows = await tx.query<{ lineId: string; open: number }>(
      `SELECT source_id AS "lineId", sum(quantity - fulfilled_qty - released_qty)::float AS open
         FROM scm_reservations
        WHERE source_type = $2 AND source_id = ANY($1::uuid[]) AND status IN ('active','partially_fulfilled')
        GROUP BY source_id`,
      [lineIds, RESERVATION_SOURCE],
    );
    for (const r of rows) out.set(r.lineId, qty(r.open));
    return out;
  }

  /**
   * Reserves as much of each need as is free in the warehouse's pickable bins (earliest expiry first).
   * Held without expiry: the order releases them when it ships, closes or is cancelled.
   */
  async reserve(
    tx: SqlExecutor, scope: SupplyScope, order: { id: string; number: string; warehouseId: string }, needs: readonly Need[],
    at?: { locationId: string; batchId?: string | null },
  ) {
    const result = new Map<string, number>();
    const rows: unknown[][] = [];
    const movements: Movement[] = [];
    for (const need of needs) {
      if (need.quantity <= 0) continue;
      const candidates = await tx.query<{ locationId: string | null; batchId: string | null; available: number }>(
        `SELECT b.location_id AS "locationId", b.batch_id AS "batchId", (b.on_hand - b.reserved)::float AS available
           FROM scm_stock_balances b
           LEFT JOIN scm_batches bt ON bt.id = b.batch_id
           LEFT JOIN scm_locations l ON l.id = b.location_id
          WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.variant_id IS NULL AND b.on_hand - b.reserved > 0 AND ${PICKABLE_SQL('b')}
            ${at ? `AND b.location_id = $3 AND ($4::boolean OR b.batch_id IS NOT DISTINCT FROM $5::uuid)` : ''}
          ORDER BY bt.expiry_date NULLS LAST, l.full_code NULLS FIRST
          FOR UPDATE OF b`,
        at ? [need.itemId, order.warehouseId, at.locationId, at.batchId === undefined, at.batchId ?? null] : [need.itemId, order.warehouseId],
      );
      let left = qty(need.quantity);
      for (const c of candidates) {
        if (left <= 0) break;
        const take = qty(Math.min(left, c.available));
        if (take <= 0) continue;
        const id = randomUUID();
        const number = await nextNumber(tx, scope.organizationId, 'reservation', {});
        rows.push([id, number, need.itemId, c.locationId, c.batchId, take, need.lineId]);
        movements.push({
          itemId: need.itemId, warehouseId: order.warehouseId, locationId: c.locationId, batchId: c.batchId, bucket: 'reserved', quantity: take,
          movementType: 'reservation', reasonCode: 'reservation', reason: `Reserved for sales order ${order.number}`,
          sourceType: 'reservation', sourceId: id, sourceRef: order.number,
        });
        left = qty(left - take);
      }
      result.set(need.lineId, qty(need.quantity - left));
    }
    for (const [id, number, itemId, locationId, batchId, quantity, lineId] of rows) {
      await tx.query(
        `INSERT INTO scm_reservations (id, workspace_id, number, item_id, warehouse_id, location_id, batch_id, quantity,
                                       source_type, source_id, source_ref, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active',$12)`,
        [id, scope.workspaceId, number, itemId, order.warehouseId, locationId, batchId, quantity, RESERVATION_SOURCE, lineId, order.number, scope.actor.userId],
      );
    }
    if (movements.length) await this.ledger.post(tx, postContext(scope), movements);
    return result;
  }

  /** Releases whatever is still held for these lines. */
  async release(tx: SqlExecutor, scope: SupplyScope, lineIds: readonly string[], reason: string) {
    if (lineIds.length === 0) return 0;
    const open = await this.openReservations(tx, lineIds);
    const live = open.filter((r) => r.open > 0);
    if (live.length) {
      await this.ledger.post(tx, postContext(scope), live.map((r): Movement => ({
        itemId: r.itemId, warehouseId: r.warehouseId, locationId: r.locationId, batchId: r.batchId,
        bucket: 'reserved', quantity: -r.open, movementType: 'reservation_release', reasonCode: 'reservation', reason,
        sourceType: 'reservation', sourceId: r.id, sourceRef: r.number,
      })));
    }
    if (open.length) {
      await tx.query(
        `UPDATE scm_reservations r SET released_qty = r.released_qty + u.qty, status = 'released', updated_at = now()
           FROM unnest($1::uuid[], $2::numeric[]) AS u(id, qty) WHERE r.id = u.id`,
        [open.map((r) => r.id), open.map((r) => Math.max(r.open, 0))],
      );
    }
    return qty(live.reduce((s, r) => s + r.open, 0));
  }

  /** Releases part of one reservation (stock a picker could not find), leaving the rest held. */
  async releasePart(tx: SqlExecutor, scope: SupplyScope, reservationId: string, quantity: number, reason: string) {
    const [r] = await tx.query<OpenReservation>(
      `SELECT id, source_id AS "lineId", item_id AS "itemId", warehouse_id AS "warehouseId", location_id AS "locationId", batch_id AS "batchId",
              (quantity - fulfilled_qty - released_qty)::float AS open, number
         FROM scm_reservations WHERE id = $1 AND status IN ('active','partially_fulfilled') FOR UPDATE`,
      [reservationId],
    );
    const take = qty(Math.min(quantity, r?.open ?? 0));
    if (!r || take <= 0) return 0;
    await this.ledger.post(tx, postContext(scope), [{
      itemId: r.itemId, warehouseId: r.warehouseId, locationId: r.locationId, batchId: r.batchId, bucket: 'reserved', quantity: -take,
      movementType: 'reservation_release', reasonCode: 'reservation', reason, sourceType: 'reservation', sourceId: r.id, sourceRef: r.number,
    }]);
    await tx.query(
      `UPDATE scm_reservations SET released_qty = released_qty + $2,
              status = CASE WHEN quantity - fulfilled_qty - released_qty - $2 > 0 THEN status WHEN fulfilled_qty > 0 THEN 'fulfilled' ELSE 'released' END,
              updated_at = now()
        WHERE id = $1`,
      [r.id, take],
    );
    return take;
  }

  /**
   * Issues stock for a delivery: each line first consumes its own reservations, then takes free stock.
   * Returns the cost of goods issued per delivery line.
   */
  async ship(tx: SqlExecutor, scope: SupplyScope, delivery: { id: string; number: string; warehouseId: string; orderNumber: string }, lines: readonly ShipLine[]) {
    const movements: Movement[] = [];
    const owner: (number | null)[] = [];
    const reservations = await this.openReservations(tx, lines.map((l) => l.orderLineId));
    const base = { warehouseId: delivery.warehouseId, sourceType: DELIVERY_SOURCE, sourceId: delivery.id, sourceRef: delivery.number };

    for (const [i, line] of lines.entries()) {
      const tracking = await tx.query<{ trackSerial: boolean }>(`SELECT track_serial AS "trackSerial" FROM scm_items WHERE id = $1`, [line.itemId]);
      if (tracking[0]?.trackSerial) {
        throw new ValidationError({ [`lines.${i}`]: `${line.sku} is serial-tracked; ship it through Supply → Pick & issue so serial numbers are recorded` });
      }
      let left = qty(line.quantity);
      for (const r of reservations.filter((x) => x.lineId === line.orderLineId && x.open > 0)) {
        if (left <= 0) break;
        const take = qty(Math.min(left, r.open));
        const reason = `Shipped on ${delivery.number} for ${delivery.orderNumber}`;
        movements.push({ ...base, itemId: line.itemId, locationId: r.locationId, batchId: r.batchId, bucket: 'reserved', quantity: -take,
          movementType: 'issue', reasonCode: 'issue', reason, sourceLineId: line.deliveryLineId });
        owner.push(null);
        movements.push({ ...base, itemId: line.itemId, locationId: r.locationId, batchId: r.batchId, bucket: 'on_hand', quantity: -take,
          movementType: 'issue', reasonCode: 'issue', reason, sourceLineId: line.deliveryLineId });
        owner.push(i);
        r.open = qty(r.open - take);
        await tx.query(
          `UPDATE scm_reservations SET fulfilled_qty = fulfilled_qty + $2,
                  status = CASE WHEN quantity - fulfilled_qty - $2 - released_qty <= 0 THEN 'fulfilled' ELSE 'partially_fulfilled' END,
                  updated_at = now()
            WHERE id = $1`,
          [r.id, take],
        );
        left = qty(left - take);
      }
      if (left > 0) {
        for (const pick of await this.free(tx, scope, delivery.warehouseId, line, left)) {
          movements.push({ ...base, itemId: line.itemId, locationId: pick.locationId, batchId: pick.batchId, bucket: 'on_hand', quantity: -pick.quantity,
            movementType: 'issue', reasonCode: 'issue', reason: `Shipped on ${delivery.number} for ${delivery.orderNumber}`, sourceLineId: line.deliveryLineId });
          owner.push(i);
        }
      }
    }
    const posted = movements.length ? await this.ledger.post(tx, { ...postContext(scope), correlationId: randomUUID() }, movements) : [];
    const values = lines.map(() => 0);
    posted.forEach((p, j) => {
      const k = owner[j];
      if (k !== null && k !== undefined) values[k] = (values[k] ?? 0) - p.totalValue;
    });
    return values;
  }

  /**
   * Issues a picked delivery from exactly the reservations its pick tasks drew on (same bin and batch).
   * Returns the cost of goods issued per delivery line id.
   */
  async shipPicked(tx: SqlExecutor, scope: SupplyScope, delivery: { id: string; number: string; warehouseId: string; orderNumber: string }, picks: readonly PickedStock[]) {
    const movements: Movement[] = [];
    const owner: string[] = [];
    const base = { warehouseId: delivery.warehouseId, sourceType: DELIVERY_SOURCE, sourceId: delivery.id, sourceRef: delivery.number };
    const reason = `Shipped on ${delivery.number} for ${delivery.orderNumber}`;
    const ids = [...new Set(picks.map((p) => p.reservationId))];
    const held = new Map((await tx.query<{ id: string; open: number }>(
      `SELECT id, (quantity - fulfilled_qty - released_qty)::float AS open FROM scm_reservations
        WHERE id = ANY($1::uuid[]) AND status IN ('active','partially_fulfilled') ORDER BY id FOR UPDATE`,
      [ids],
    )).map((r) => [r.id, r.open]));
    for (const pick of picks) {
      if (pick.quantity <= 0) continue;
      const open = held.get(pick.reservationId) ?? 0;
      if (pick.quantity > open + 1e-9) {
        throw new ConflictError('SLS_PICK_UNRESERVED', `Picked ${pick.sku} is no longer held for this order (${qty(Math.max(open, 0))} left on the reservation); re-release the wave`);
      }
      held.set(pick.reservationId, qty(open - pick.quantity));
      movements.push({ ...base, itemId: pick.itemId, locationId: pick.locationId, batchId: pick.batchId, bucket: 'reserved', quantity: -pick.quantity,
        movementType: 'issue', reasonCode: 'issue', reason, sourceLineId: pick.deliveryLineId });
      owner.push('');
      movements.push({ ...base, itemId: pick.itemId, locationId: pick.locationId, batchId: pick.batchId, bucket: 'on_hand', quantity: -pick.quantity,
        movementType: 'issue', reasonCode: 'issue', reason, sourceLineId: pick.deliveryLineId });
      owner.push(pick.deliveryLineId);
      await tx.query(
        `UPDATE scm_reservations SET fulfilled_qty = fulfilled_qty + $2,
                status = CASE WHEN quantity - fulfilled_qty - $2 - released_qty <= 0 THEN 'fulfilled' ELSE 'partially_fulfilled' END,
                updated_at = now()
          WHERE id = $1`,
        [pick.reservationId, pick.quantity],
      );
    }
    const posted = movements.length ? await this.ledger.post(tx, { ...postContext(scope), correlationId: randomUUID() }, movements) : [];
    const values = new Map<string, number>();
    posted.forEach((p, j) => {
      const line = owner[j];
      if (line) values.set(line, (values.get(line) ?? 0) - p.totalValue);
    });
    return values;
  }

  private async free(tx: SqlExecutor, scope: SupplyScope, warehouseId: string, line: ShipLine, quantity: number) {
    const rows = await tx.query<{ locationId: string | null; batchId: string | null; free: number }>(
      `SELECT s.location_id AS "locationId", s.batch_id AS "batchId", (s.on_hand - s.reserved)::float AS free
         FROM scm_stock_balances s
         LEFT JOIN scm_batches b ON b.id = s.batch_id
        WHERE s.item_id = $1 AND s.warehouse_id = $2 AND s.variant_id IS NULL AND s.on_hand - s.reserved > 0 AND ${PICKABLE_SQL('s')}
        ORDER BY b.expiry_date NULLS LAST, (s.location_id IS NULL), s.on_hand - s.reserved DESC
        FOR UPDATE OF s`,
      [line.itemId, warehouseId],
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
        throw new ConflictError('INSUFFICIENT_STOCK', `Not enough ${line.sku} ready to ship in this warehouse (stock still in receiving or quarantine does not count): short by ${left}`, { itemId: line.itemId, shortBy: left });
      }
      picks.push({ locationId: null, batchId: null, quantity: left });
    }
    return picks;
  }

  private openReservations(tx: SqlExecutor, lineIds: readonly string[]) {
    return tx.query<OpenReservation>(
      `SELECT id, source_id AS "lineId", item_id AS "itemId", warehouse_id AS "warehouseId", location_id AS "locationId", batch_id AS "batchId",
              (quantity - fulfilled_qty - released_qty)::float AS open, number
         FROM scm_reservations
        WHERE source_type = $2 AND source_id = ANY($1::uuid[]) AND status IN ('active','partially_fulfilled')
        ORDER BY created_at, id FOR UPDATE`,
      [lineIds, RESERVATION_SOURCE],
    );
  }
}
