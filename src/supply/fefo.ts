import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { ValidationError } from '../errors/validation-error.js';
import { qty } from './common.js';

export type Allocation = { locationId: string | null; batchId: string | null; quantity: number };

/**
 * Locks and picks free stock (on hand − reserved) first-expiry-first-out, then by bin code.
 * `locationId` limits the pick to that bin and the bins beneath it. Throws when short unless
 * `partial` is set, in which case whatever is free is returned.
 */
export async function allocateFefo(
  tx: SqlExecutor,
  input: { itemId: string; warehouseId: string; locationId?: string | null; quantity: number; sku?: string; partial?: boolean },
): Promise<Allocation[]> {
  const rows = await tx.query<{ locationId: string | null; batchId: string | null; free: number }>(
    `SELECT b.location_id AS "locationId", b.batch_id AS "batchId", (b.on_hand - b.reserved)::float AS free
       FROM scm_stock_balances b
       LEFT JOIN scm_batches bt ON bt.id = b.batch_id
       LEFT JOIN scm_locations l ON l.id = b.location_id
      WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.on_hand - b.reserved > 0 AND b.variant_id IS NULL
        AND (bt.expiry_date IS NULL OR bt.expiry_date >= current_date)
        AND ($3::uuid IS NULL OR b.location_id IN (
              WITH RECURSIVE sub AS (SELECT id FROM scm_locations WHERE id = $3
                UNION ALL SELECT x.id FROM scm_locations x JOIN sub ON x.parent_id = sub.id) SELECT id FROM sub))
      ORDER BY bt.expiry_date NULLS LAST, l.full_code NULLS FIRST
      FOR UPDATE OF b`,
    [input.itemId, input.warehouseId, input.locationId ?? null],
  );
  const picks: Allocation[] = [];
  let left = qty(input.quantity);
  for (const r of rows) {
    if (left <= 0) break;
    const take = qty(Math.min(left, r.free));
    if (take <= 0) continue;
    picks.push({ locationId: r.locationId, batchId: r.batchId, quantity: take });
    left = qty(left - take);
  }
  if (left > 1e-9 && !input.partial) {
    const free = qty(input.quantity - left);
    throw new ValidationError({ quantity: `Only ${free} of ${input.sku ?? 'this item'} is free to use here (unexpired, unreserved)` });
  }
  return picks;
}
