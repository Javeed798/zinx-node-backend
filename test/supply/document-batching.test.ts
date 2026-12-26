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

async function setup(prefix: string) {
  const { admin } = h.tenant;
  const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
  const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: `${prefix}-WH`, name: `${prefix} WH` })).id;
  const items: string[] = [];
  for (const n of [1, 2, 3]) {
    items.push(ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: `${prefix}-${n}`, name: `${prefix} ${n}`, stockUomId: uom, standardCost: 4 })).id);
  }
  return { wh, items };
}

describe('batched document edits', () => {
  it('edits, removes and appends PO lines in one revision and rejects a repeated line', async () => {
    const { admin } = h.tenant;
    const { wh, items } = await setup('POB');
    const vendor = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
      name: 'Batch Vendor', email: 'batch@vendor.test', taxId: 'T-POB', bankDetails: { accountNumber: '1', bankName: 'B' },
    })).id;
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${vendor}/submit`)));
    await h.approveAll(h.tenant, vendor);

    const po = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), {
      vendorId: vendor, deliveryWarehouseId: wh,
      lines: [{ itemId: items[0], quantity: 2, unitPrice: 5 }, { itemId: items[1], quantity: 3, unitPrice: 6 }],
    }));
    const before = await h.admin.query<{ id: string; itemId: string }>(`SELECT id, item_id AS "itemId" FROM scm_po_lines WHERE po_id = $1 ORDER BY line_no`, [po.id]);
    const [keep] = before.rows;

    ok(await h.api(admin, 'PATCH', h.ws(h.tenant, `/purchase-orders/${po.id}`), {
      lines: [{ id: keep!.id, itemId: items[0], quantity: 7, unitPrice: 5 }, { itemId: items[2], quantity: 1, unitPrice: 9 }],
    }));
    const after = await h.admin.query<{ id: string; itemId: string; qty: number; lineNo: number }>(
      `SELECT id, item_id AS "itemId", quantity::float AS qty, line_no AS "lineNo" FROM scm_po_lines WHERE po_id = $1 ORDER BY line_no`,
      [po.id],
    );
    expect(after.rows.map((r) => [r.itemId, r.qty, r.lineNo])).toEqual([[items[0], 7, 1], [items[2], 1, 3]]);
    expect(after.rows[0]!.id).toBe(keep!.id);

    const repeated = await h.api(admin, 'PATCH', h.ws(h.tenant, `/purchase-orders/${po.id}`), {
      lines: [{ id: keep!.id, itemId: items[0], quantity: 1, unitPrice: 5 }, { id: keep!.id, itemId: items[0], quantity: 2, unitPrice: 5 }],
    });
    expect(repeated.status).toBeGreaterThanOrEqual(400);
    expect(repeated.status).toBeLessThan(500);
    const unchanged = await h.admin.query(`SELECT 1 FROM scm_po_lines WHERE po_id = $1`, [po.id]);
    expect(unchanged.rowCount).toBe(2);
  });

  it('records a count batch where later entries for the same line win and found items become one line', async () => {
    const { admin } = h.tenant;
    const { wh, items } = await setup('CNT');
    const count = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/counts'), { warehouseId: wh, kind: 'spot', blind: false, itemIds: [items[0]!, items[1]!] }));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/counts/${count.id}/start`), {}));

    const record = (lines: unknown[]) => h.api(admin, 'POST', h.ws(h.tenant, `/counts/${count.id}/record`), { lines });
    ok(await record([
      { itemId: items[0], countedQty: 2 },
      { itemId: items[2], countedQty: 3, note: 'shelf' },
      { itemId: items[0], countedQty: 5 },
      { itemId: items[2], countedQty: 4 },
    ]));
    const lines = async () =>
      (await h.admin.query<{ id: string; itemId: string; qty: number; note: string | null; cost: number }>(
        `SELECT id, item_id AS "itemId", counted_qty::float AS qty, note, unit_cost::float AS cost FROM scm_stock_count_lines WHERE count_id = $1 AND counted_qty IS NOT NULL ORDER BY item_id`,
        [count.id],
      )).rows;
    const first = await lines();
    const byItem = new Map(first.map((l) => [l.itemId, l]));
    expect(first.filter((l) => l.itemId === items[2])).toHaveLength(1);
    expect(byItem.get(items[0]!)?.qty).toBe(5);
    expect(byItem.get(items[2]!)?.qty).toBe(4);
    expect(byItem.get(items[2]!)?.cost).toBe(4);

    const lineId = byItem.get(items[0]!)!.id;
    ok(await record([{ lineId, countedQty: 1 }, { lineId, countedQty: 9, note: 'recount' }]));
    expect((await lines()).find((l) => l.id === lineId)).toMatchObject({ qty: 9, note: 'recount' });

    const unknown = await record([{ lineId, countedQty: 2 }, { lineId: '00000000-0000-4000-8000-000000000000', countedQty: 1 }]);
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(unknown.status).toBeLessThan(500);
    expect((await lines()).find((l) => l.id === lineId)?.qty).toBe(9);
  });
});
