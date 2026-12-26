import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { bulkInsert } from '../platform/sql/bulk.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { SupplySettings } from './access.js';
import { type AuditActor, money, num, qty } from './common.js';

export type StockBucket = 'on_hand' | 'reserved' | 'quarantined' | 'damaged' | 'in_transit';

export type MovementType =
  | 'opening'
  | 'receipt'
  | 'inspection_accept'
  | 'inspection_reject'
  | 'adjustment'
  | 'count_variance'
  | 'transfer_out'
  | 'transfer_in'
  | 'transfer_damage'
  | 'issue'
  | 'consumption'
  | 'reservation'
  | 'reservation_release'
  | 'bin_move'
  | 'purchase_return'
  | 'maintenance_issue'
  | 'asset_capitalization'
  | 'reclassification'
  | 'kit_assembly'
  | 'kit_disassembly'
  | 'customer_return';

export type ReasonCode =
  | 'opening' | 'receipt' | 'inspection' | 'correction' | 'damage' | 'loss' | 'theft' | 'found' | 'expiry'
  | 'write_off' | 'count_variance' | 'quality' | 'transfer' | 'issue' | 'consumption' | 'reservation'
  | 'putaway' | 'return_to_vendor' | 'customer_return' | 'maintenance' | 'capitalization' | 'kitting' | 'other';

export type Movement = {
  itemId: string;
  variantId?: string | null;
  warehouseId: string;
  locationId?: string | null;
  batchId?: string | null;
  bucket: StockBucket;
  /** Signed quantity in the item's stock UOM. */
  quantity: number;
  /** Inbound on_hand cost per stock unit; outbound cost is always derived from the valuation method. */
  unitCost?: number | null;
  movementType: MovementType;
  reasonCode: ReasonCode;
  reason: string;
  sourceType: string;
  sourceId?: string | null;
  sourceLineId?: string | null;
  sourceRef?: string | null;
  serialNos?: string[] | null;
  enteredQty?: number | null;
  enteredUomId?: string | null;
};

export type PostContext = {
  organizationId: string;
  workspaceId: string;
  actor: AuditActor;
  settings: Pick<SupplySettings, 'valuationMethod' | 'allowNegativeStock'>;
  correlationId?: string;
};

export type PostedLine = {
  ledgerId: string;
  itemId: string;
  warehouseId: string;
  locationId: string | null;
  batchId: string | null;
  bucket: StockBucket;
  quantity: number;
  unitCost: number;
  totalValue: number;
  balanceAfter: number;
};

type BalanceRow = {
  id: string;
  itemId: string;
  variantId: string | null;
  warehouseId: string;
  locationId: string | null;
  batchId: string | null;
  onHand: number;
  reserved: number;
  quarantined: number;
  damaged: number;
  inTransit: number;
  value: number;
  allowNegative: boolean;
};

type ItemRow = {
  id: string;
  sku: string;
  name: string;
  itemType: string;
  valuationMethod: string | null;
  standardCost: number;
  averageCost: number;
  workspaceId: string;
};

const BUCKET_FIELD: Record<StockBucket, keyof Pick<BalanceRow, 'onHand' | 'reserved' | 'quarantined' | 'damaged' | 'inTransit'>> = {
  on_hand: 'onHand',
  reserved: 'reserved',
  quarantined: 'quarantined',
  damaged: 'damaged',
  in_transit: 'inTransit',
};

const ZERO = '00000000-0000-0000-0000-000000000000';

function balanceKey(m: Pick<Movement, 'itemId' | 'variantId' | 'warehouseId' | 'locationId' | 'batchId'>): string {
  return [m.itemId, m.variantId ?? ZERO, m.warehouseId, m.locationId ?? ZERO, m.batchId ?? ZERO].join('|');
}

/**
 * The only code path that changes stock. Every movement:
 * - locks the item rows (costing) then the balance rows, both in a fixed order,
 *   so concurrent postings serialise instead of deadlocking or racing;
 * - validates the resulting balances (no negative stock unless explicitly
 *   allowed, reserved never above on-hand) before anything is written;
 * - values outbound on-hand stock by FIFO layers, weighted average or standard cost;
 * - writes an immutable ledger row with the running balance after the movement.
 * Callers run it inside the same transaction as the business document.
 */
export class StockLedger {
  async post(tx: SqlExecutor, ctx: PostContext, movements: readonly Movement[]): Promise<PostedLine[]> {
    if (movements.length === 0) return [];
    for (const m of movements) {
      if (!Number.isFinite(m.quantity) || qty(m.quantity) === 0) {
        throw new ValidationError({ quantity: 'Movement quantity must be a non-zero number' });
      }
      if (!m.reason?.trim()) throw new ValidationError({ reason: 'Every stock movement needs a reason' });
    }
    const correlationId = ctx.correlationId ?? randomUUID();

    // Group once; every later lookup is O(1) by balance key.
    const keyOf = movements.map(balanceKey);
    const groups = new Map<string, Movement[]>();
    movements.forEach((m, i) => {
      const bucket = groups.get(keyOf[i]!);
      if (bucket) bucket.push(m);
      else groups.set(keyOf[i]!, [m]);
    });

    // 1. Lock items (costing state) in id order — one statement, rows locked in ORDER BY order.
    const itemIds = [...new Set(movements.map((m) => m.itemId))].sort();
    const itemRows = await tx.query<ItemRow>(
      `SELECT id, sku, name, item_type AS "itemType", valuation_method AS "valuationMethod",
              standard_cost::float AS "standardCost", average_cost::float AS "averageCost", workspace_id AS "workspaceId"
         FROM scm_items WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
      [itemIds],
    );
    const items = new Map(itemRows.map((r) => [r.id, r]));
    for (const itemId of itemIds) {
      const item = items.get(itemId);
      if (!item || item.workspaceId !== ctx.workspaceId) throw new ValidationError({ itemId: 'Unknown item' });
      if (item.itemType === 'service') throw new ValidationError({ itemId: `${item.sku} is a service and has no stock` });
    }

    // 2. Validate placements in bulk, then ensure + lock balance rows in key order.
    const keys = [...groups.keys()].sort();
    const samples = keys.map((k) => groups.get(k)![0]!);
    await this.assertPlacements(tx, ctx.workspaceId, samples);
    await bulkInsert(
      tx,
      'scm_stock_balances',
      ['id', 'workspace_id', 'item_id', 'variant_id', 'warehouse_id', 'location_id', 'batch_id', 'allow_negative'],
      samples.map((s) => [randomUUID(), ctx.workspaceId, s.itemId, s.variantId ?? null, s.warehouseId, s.locationId ?? null, s.batchId ?? null, ctx.settings.allowNegativeStock]),
      `ON CONFLICT (item_id, COALESCE(variant_id, '${ZERO}'::uuid), warehouse_id,
                    COALESCE(location_id, '${ZERO}'::uuid), COALESCE(batch_id, '${ZERO}'::uuid)) DO NOTHING`,
    );
    const balanceRows = await tx.query<BalanceRow>(
      `SELECT b.id, b.item_id AS "itemId", b.variant_id AS "variantId", b.warehouse_id AS "warehouseId",
              b.location_id AS "locationId", b.batch_id AS "batchId",
              b.on_hand::float AS "onHand", b.reserved::float AS reserved, b.quarantined::float AS quarantined,
              b.damaged::float AS damaged, b.in_transit::float AS "inTransit", b.value::float AS value,
              b.allow_negative AS "allowNegative"
         FROM scm_stock_balances b
         JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[]) AS k(item_id, variant_id, warehouse_id, location_id, batch_id)
           ON b.item_id = k.item_id AND COALESCE(b.variant_id, '${ZERO}'::uuid) = k.variant_id AND b.warehouse_id = k.warehouse_id
          AND COALESCE(b.location_id, '${ZERO}'::uuid) = k.location_id AND COALESCE(b.batch_id, '${ZERO}'::uuid) = k.batch_id
        ORDER BY b.item_id, COALESCE(b.variant_id, '${ZERO}'::uuid), b.warehouse_id, COALESCE(b.location_id, '${ZERO}'::uuid), COALESCE(b.batch_id, '${ZERO}'::uuid)
          FOR UPDATE OF b`,
      [
        samples.map((s) => s.itemId),
        samples.map((s) => s.variantId ?? ZERO),
        samples.map((s) => s.warehouseId),
        samples.map((s) => s.locationId ?? ZERO),
        samples.map((s) => s.batchId ?? ZERO),
      ],
    );
    const balances = new Map(balanceRows.map((b) => [balanceKey(b), b]));
    if (balances.size !== keys.length) throw new ConflictError('STOCK_BALANCE_MISSING', 'A stock balance could not be prepared; please retry');

    // Untouched balances of items receiving stock, for the running weighted average.
    const inboundItems = [...new Set(movements.filter((m) => m.bucket === 'on_hand' && m.quantity > 0).map((m) => m.itemId))];
    const siblings = new Map<string, { id: string; onHand: number }[]>();
    if (inboundItems.length) {
      const rows = await tx.query<{ id: string; itemId: string; onHand: number }>(
        `SELECT id, item_id AS "itemId", on_hand::float AS "onHand" FROM scm_stock_balances WHERE item_id = ANY($1::uuid[])`,
        [inboundItems],
      );
      for (const r of rows) {
        const list = siblings.get(r.itemId);
        if (list) list.push(r);
        else siblings.set(r.itemId, [r]);
      }
    }
    const lockedById = new Map(balanceRows.map((b) => [b.id, b]));
    const itemOnHand = (itemId: string) => (siblings.get(itemId) ?? []).reduce((sum, row) => sum + (lockedById.get(row.id)?.onHand ?? row.onHand), 0);
    const fifo = new FifoLayers();

    // 3. Apply movements in memory, compute costs, then validate.
    const pending: { m: Movement; balance: BalanceRow; unitCost: number; total: number; after: number; method: string; avgAfter: number }[] = [];
    for (const [index, m] of movements.entries()) {
      const item = items.get(m.itemId)!;
      const balance = balances.get(keyOf[index]!)!;
      const method = item.valuationMethod ?? ctx.settings.valuationMethod;
      const field = BUCKET_FIELD[m.bucket];
      const delta = qty(m.quantity);
      let unitCost = 0;
      let total = 0;

      if (m.bucket === 'on_hand') {
        if (delta > 0) {
          unitCost = method === 'standard' ? item.standardCost : num(m.unitCost ?? (item.averageCost || item.standardCost));
          total = money(delta * unitCost);
          const base = Math.max(itemOnHand(m.itemId), 0);
          item.averageCost = base + delta > 0 ? (base * item.averageCost + delta * num(m.unitCost ?? unitCost)) / (base + delta) : num(m.unitCost ?? unitCost);
        } else {
          unitCost = await this.outboundCost(tx, fifo, method, item, m.warehouseId, -delta);
          total = money(delta * unitCost);
        }
        balance.value = money(balance.value + total);
        balance.onHand = qty(balance.onHand + delta);
      } else {
        unitCost = num(m.unitCost ?? item.averageCost);
        total = 0;
        balance[field] = qty(balance[field] + delta);
      }
      pending.push({ m, balance, unitCost, total, after: balance[field], method, avgAfter: item.averageCost });
    }

    for (const [key, balance] of balances) {
      const item = items.get(balance.itemId)!;
      const own = groups.get(key)!;
      const allowNegative = balance.allowNegative || ctx.settings.allowNegativeStock;
      if (balance.onHand < 0 && !allowNegative) {
        const available = qty(balance.onHand - own.filter((m) => m.bucket === 'on_hand').reduce((s, m) => s + m.quantity, 0));
        throw new ConflictError(
          'INSUFFICIENT_STOCK',
          `Not enough stock of ${item.sku} (${item.name}). On hand before this movement: ${available}.`,
          { itemId: item.id, warehouseId: balance.warehouseId },
        );
      }
      if (balance.reserved > balance.onHand && !allowNegative) {
        throw new ConflictError(
          'STOCK_RESERVED',
          `Only ${qty(Math.max(balance.onHand - balance.reserved + outboundOf(own), 0))} of ${item.sku} is unreserved; the rest is held for other requests.`,
          { itemId: item.id, warehouseId: balance.warehouseId },
        );
      }
      for (const bucket of ['quarantined', 'damaged', 'in_transit', 'reserved'] as const) {
        if (balance[BUCKET_FIELD[bucket]] < 0) {
          throw new ConflictError('INSUFFICIENT_STOCK', `Not enough ${bucket.replace('_', ' ')} stock of ${item.sku} for this movement.`, {
            itemId: item.id,
            bucket,
          });
        }
      }
    }

    // 4. Persist ledger, cost layers, balances, item costing.
    const posted: PostedLine[] = pending.map((p) => ({
      ledgerId: randomUUID(), itemId: p.m.itemId, warehouseId: p.m.warehouseId, locationId: p.m.locationId ?? null,
      batchId: p.m.batchId ?? null, bucket: p.m.bucket, quantity: qty(p.m.quantity), unitCost: p.unitCost,
      totalValue: p.total, balanceAfter: p.after,
    }));
    await bulkInsert(
      tx,
      'scm_stock_ledger',
      [
        'id', 'organization_id', 'workspace_id', 'item_id', 'variant_id', 'warehouse_id', 'location_id', 'batch_id', 'serial_nos',
        'movement_type', 'bucket', 'quantity', 'balance_after', 'unit_cost', 'total_value', 'valuation_method', 'avg_cost_after',
        'entered_qty', 'entered_uom_id', 'reason_code', 'reason', 'source_type', 'source_id', 'source_line_id', 'source_ref',
        'correlation_id', 'actor_type', 'actor_id',
      ],
      pending.map((p, i) => [
        posted[i]!.ledgerId, ctx.organizationId, ctx.workspaceId, p.m.itemId, p.m.variantId ?? null, p.m.warehouseId,
        p.m.locationId ?? null, p.m.batchId ?? null, p.m.serialNos ?? [],
        p.m.movementType, p.m.bucket, qty(p.m.quantity), p.after, p.unitCost, p.total, p.method, p.avgAfter,
        p.m.enteredQty ?? null, p.m.enteredUomId ?? null, p.m.reasonCode, p.m.reason.trim(), p.m.sourceType,
        p.m.sourceId ?? null, p.m.sourceLineId ?? null, p.m.sourceRef ?? null, correlationId, ctx.actor.type, ctx.actor.id,
      ]),
    );
    const needsLayers = pending.some((p) => p.m.bucket === 'on_hand' && p.m.quantity > 0 && p.method === 'fifo');
    const receivedAt = needsLayers ? (await tx.query<{ ts: string }>(`SELECT now()::text AS ts`))[0]!.ts : null;
    const newLayers = pending.flatMap((p, i) =>
      p.m.bucket === 'on_hand' && p.m.quantity > 0 && p.method === 'fifo'
        ? [[randomUUID(), ctx.workspaceId, p.m.itemId, p.m.warehouseId, posted[i]!.ledgerId, receivedAt, qty(p.m.quantity), qty(p.m.quantity), p.unitCost]]
        : [],
    );
    await bulkInsert(tx, 'scm_cost_layers', ['id', 'workspace_id', 'item_id', 'warehouse_id', 'ledger_id', 'received_at', 'original_qty', 'remaining_qty', 'unit_cost'], newLayers);
    await fifo.persist(tx);

    const touched = [...balances.values()];
    await tx.query(
      `UPDATE scm_stock_balances b
          SET on_hand = u.on_hand, reserved = u.reserved, quarantined = u.quarantined, damaged = u.damaged, in_transit = u.in_transit,
              value = CASE WHEN u.on_hand = 0 THEN 0 ELSE u.value END, last_movement_at = now(), updated_at = now()
         FROM unnest($1::uuid[], $2::numeric[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[])
              AS u(id, on_hand, reserved, quarantined, damaged, in_transit, value)
        WHERE b.id = u.id`,
      [
        touched.map((b) => b.id), touched.map((b) => b.onHand), touched.map((b) => b.reserved), touched.map((b) => b.quarantined),
        touched.map((b) => b.damaged), touched.map((b) => b.inTransit), touched.map((b) => b.value),
      ],
    );
    const costed = [...items.values()];
    await tx.query(
      `UPDATE scm_items i SET average_cost = u.cost, updated_at = now() FROM unnest($1::uuid[], $2::numeric[]) AS u(id, cost) WHERE i.id = u.id`,
      [costed.map((i) => i.id), costed.map((i) => Math.max(0, Number(i.averageCost.toFixed(4))))],
    );
    return posted;
  }

  /** Cost per unit for stock leaving on-hand; consumes FIFO layers when that method applies. */
  private async outboundCost(tx: SqlExecutor, fifo: FifoLayers, method: string, item: ItemRow, warehouseId: string, quantity: number): Promise<number> {
    if (method === 'standard') return item.standardCost;
    if (method !== 'fifo') return item.averageCost || item.standardCost;
    const { cost, uncovered } = await fifo.consume(tx, item.id, warehouseId, quantity);
    const total = cost + uncovered * (item.averageCost || item.standardCost);
    return quantity > 0 ? Number((total / quantity).toFixed(4)) : 0;
  }

  /** Validates every distinct warehouse / bin / batch in three statements regardless of line count. */
  private async assertPlacements(tx: SqlExecutor, workspaceId: string, samples: readonly Movement[]): Promise<void> {
    const warehouseIds = [...new Set(samples.map((m) => m.warehouseId))];
    const warehouses = new Map(
      (await tx.query<{ id: string; status: string }>(
        `SELECT id, status FROM scm_warehouses WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND deleted_at IS NULL`,
        [warehouseIds, workspaceId],
      )).map((w) => [w.id, w.status]),
    );
    const locationIds = [...new Set(samples.flatMap((m) => (m.locationId ? [m.locationId] : [])))];
    const locations = locationIds.length
      ? new Map(
          (await tx.query<{ id: string; warehouseId: string }>(
            `SELECT id, warehouse_id AS "warehouseId" FROM scm_locations WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND is_active`,
            [locationIds],
          )).map((l) => [l.id, l.warehouseId]),
        )
      : new Map<string, string>();
    const batchIds = [...new Set(samples.flatMap((m) => (m.batchId ? [m.batchId] : [])))];
    const batches = batchIds.length
      ? new Map((await tx.query<{ id: string; itemId: string }>(`SELECT id, item_id AS "itemId" FROM scm_batches WHERE id = ANY($1::uuid[])`, [batchIds])).map((b) => [b.id, b.itemId]))
      : new Map<string, string>();

    for (const m of samples) {
      const status = warehouses.get(m.warehouseId);
      if (status === undefined) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
      if (status === 'inactive') throw new ConflictError('WAREHOUSE_INACTIVE', 'This warehouse is inactive and cannot move stock');
      if (m.locationId && locations.get(m.locationId) !== m.warehouseId) throw new ValidationError({ locationId: 'That bin does not belong to this warehouse' });
      if (m.batchId && batches.get(m.batchId) !== m.itemId) throw new ValidationError({ batchId: 'That batch does not belong to this item' });
    }
  }
}

function outboundOf(own: readonly Movement[]): number {
  return own.filter((m) => m.bucket === 'on_hand' && m.quantity < 0).reduce((s, m) => s - m.quantity, 0);
}

type Layer = { id: string; remaining: number; unitCost: number; taken: number };

/**
 * FIFO cost layers for one posting: each (item, warehouse) queue is locked and loaded once,
 * consumed in memory across movements, and written back in a single statement.
 */
export class FifoLayers {
  private readonly queues = new Map<string, Layer[]>();

  async consume(tx: SqlExecutor, itemId: string, warehouseId: string, quantity: number): Promise<{ cost: number; uncovered: number }> {
    const key = `${itemId}|${warehouseId}`;
    let queue = this.queues.get(key);
    if (!queue) {
      const rows = await tx.query<{ id: string; remaining: number; unitCost: number }>(
        `SELECT id, remaining_qty::float AS remaining, unit_cost::float AS "unitCost"
           FROM scm_cost_layers WHERE item_id = $1 AND warehouse_id = $2 AND remaining_qty > 0
          ORDER BY received_at, id FOR UPDATE`,
        [itemId, warehouseId],
      );
      queue = rows.map((r) => ({ ...r, taken: 0 }));
      this.queues.set(key, queue);
    }
    let left = quantity;
    let cost = 0;
    for (const layer of queue) {
      if (left <= 0) break;
      const available = qty(layer.remaining - layer.taken);
      if (available <= 0) continue;
      const take = Math.min(left, available);
      layer.taken = qty(layer.taken + take);
      cost += take * layer.unitCost;
      left = qty(left - take);
    }
    return { cost, uncovered: Math.max(left, 0) };
  }

  async persist(tx: SqlExecutor): Promise<void> {
    const used = [...this.queues.values()].flat().filter((l) => l.taken > 0);
    if (used.length === 0) return;
    await tx.query(
      `UPDATE scm_cost_layers c SET remaining_qty = c.remaining_qty - u.taken FROM unnest($1::uuid[], $2::numeric[]) AS u(id, taken) WHERE c.id = u.id`,
      [used.map((l) => l.id), used.map((l) => l.taken)],
    );
  }
}

/** Finds or creates a batch row for batch-tracked items. */
export async function ensureBatch(
  tx: SqlExecutor,
  workspaceId: string,
  itemId: string,
  batchNo: string,
  extra: { manufacturedOn?: string | null; expiryDate?: string | null; sourceRef?: string | null } = {},
): Promise<string> {
  const existing = await tx.query<{ id: string }>(
    `SELECT id FROM scm_batches WHERE item_id = $1 AND lower(batch_no) = lower($2)`,
    [itemId, batchNo.trim()],
  );
  if (existing[0]) return existing[0].id;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO scm_batches (id, workspace_id, item_id, batch_no, manufactured_on, expiry_date, source_ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, workspaceId, itemId, batchNo.trim(), extra.manufacturedOn ?? null, extra.expiryDate ?? null, extra.sourceRef ?? null],
  );
  return id;
}

/** Serial numbers: unique per item; status tracks where each unit is. */
export async function upsertSerials(
  tx: SqlExecutor,
  workspaceId: string,
  itemId: string,
  serials: readonly string[],
  next: { status: string; warehouseId: string | null; locationId?: string | null; batchId?: string | null; sourceRef?: string | null; expect?: readonly string[] },
): Promise<void> {
  const clean = [...new Set(serials.map((s) => s.trim()).filter(Boolean))];
  if (clean.length !== serials.length) throw new ValidationError({ serialNos: 'Serial numbers must be unique and non-empty' });
  if (clean.length === 0) return;
  const lowered = clean.map((s) => s.toLowerCase());
  if (new Set(lowered).size !== lowered.length) throw new ValidationError({ serialNos: 'Serial numbers must be unique and non-empty' });

  const rows = await tx.query<{ id: string; key: string; status: string }>(
    `SELECT id, lower(serial_no) AS key, status FROM scm_serials WHERE item_id = $1 AND lower(serial_no) = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [itemId, lowered],
  );
  const existing = new Map(rows.map((r) => [r.key, r]));
  const updates: string[] = [];
  const inserts: unknown[][] = [];
  for (const [i, serial] of clean.entries()) {
    const row = existing.get(lowered[i]!);
    if (row) {
      if (next.expect && !next.expect.includes(row.status)) throw new ConflictError('SERIAL_STATE', `Serial ${serial} is ${row.status.replace(/_/g, ' ')}`);
      updates.push(row.id);
    } else {
      if (next.expect && !next.expect.includes('new')) throw new ConflictError('SERIAL_UNKNOWN', `Serial ${serial} is not in stock`);
      inserts.push([randomUUID(), workspaceId, itemId, serial, next.batchId ?? null, next.warehouseId, next.locationId ?? null, next.status, next.sourceRef ?? null]);
    }
  }
  if (updates.length) {
    await tx.query(
      `UPDATE scm_serials SET status = $2, warehouse_id = $3, location_id = $4, batch_id = COALESCE($5, batch_id),
              source_ref = COALESCE($6, source_ref), updated_at = now() WHERE id = ANY($1::uuid[])`,
      [updates, next.status, next.warehouseId, next.locationId ?? null, next.batchId ?? null, next.sourceRef ?? null],
    );
  }
  await bulkInsert(tx, 'scm_serials', ['id', 'workspace_id', 'item_id', 'serial_no', 'batch_id', 'warehouse_id', 'location_id', 'status', 'source_ref'], inserts);
}
