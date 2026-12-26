import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
}, 60_000);
afterAll(async () => {
  await h?.close();
}, 60_000);

function ok<T>(res: { status: number; body: T }): T {
  if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

describe('batched stock documents', () => {
  it('stores every adjustment line in order and the reorder job never duplicates open suggestions', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'BATCH-WH', name: 'Batch WH' })).id;
    const items = await Promise.all(
      ['BATCH-1', 'BATCH-2', 'BATCH-3'].map(async (sku) =>
        ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku, name: sku, stockUomId: uom, standardCost: 3, reorderLevel: 10, reorderQty: 25 })).id,
      ),
    );

    const adj = ok(
      await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/adjustments'), {
        warehouseId: wh, reasonCode: 'opening', reason: 'Opening balance', lines: items.map((itemId, i) => ({ itemId, qtyDelta: i + 1, unitCost: 3 })),
      }),
    );
    const lines = await h.admin.query<{ itemId: string; qty: number }>(
      `SELECT item_id AS "itemId", qty_delta::float AS qty FROM scm_stock_adjustment_lines WHERE adjustment_id = $1 ORDER BY qty_delta`,
      [adj.id],
    );
    expect(lines.rows).toEqual(items.map((itemId, i) => ({ itemId, qty: i + 1 })));

    for (let run = 0; run < 2; run++) ok(await h.api(admin, 'POST', h.ws(h.tenant, '/automation/rules/reorder/run')));
    const open = await h.admin.query<{ itemId: string; n: number; suggested: number }>(
      `SELECT item_id AS "itemId", count(*)::int AS n, max(suggested_qty)::float AS suggested
         FROM scm_reorder_suggestions WHERE item_id = ANY($1::uuid[]) AND status = 'open' GROUP BY item_id`,
      [items],
    );
    expect(open.rows).toHaveLength(3);
    for (const r of open.rows) {
      expect(r.n).toBe(1);
      expect(r.suggested).toBe(25);
    }
  });
});
