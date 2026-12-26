import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Movement, StockLedger } from '../../src/supply/ledger.js';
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

describe('stock ledger — batched posting', () => {
  it('values FIFO issues oldest-layer first across lines and warehouses in one posting', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    const whA = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'FIFO-A', name: 'FIFO A' })).id;
    const whB = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'FIFO-B', name: 'FIFO B' })).id;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'FIFO-1', name: 'Layered', stockUomId: uom, standardCost: 1 })).id;

    const ledger = new StockLedger();
    const ctx = {
      organizationId: h.tenant.organizationId, workspaceId: h.tenant.workspaceId, actor: { type: 'user' as const, id: admin.userId },
      settings: { valuationMethod: 'fifo' as const, allowNegativeStock: false },
    };
    const move = (warehouseId: string, quantity: number, unitCost?: number): Movement => ({
      itemId: item, warehouseId, bucket: 'on_hand', quantity, unitCost, movementType: quantity > 0 ? 'receipt' : 'issue',
      reasonCode: quantity > 0 ? 'receipt' : 'issue', reason: 'fifo e2e', sourceType: 'test', sourceId: randomUUID(),
    });

    await h.sql.run((tx) => ledger.post(tx, ctx, [move(whA, 5, 10), move(whB, 4, 30)]));
    await h.sql.run((tx) => ledger.post(tx, ctx, [move(whA, 5, 20)]));

    // Two issues from A in one posting share the layer queue: 3@10, then 2@10 + 2@20.
    const posted = await h.sql.run((tx) => ledger.post(tx, ctx, [move(whA, -3), move(whA, -4), move(whB, -1)]));
    expect(posted.map((p) => p.unitCost)).toEqual([10, 15, 30]);
    expect(posted.map((p) => p.balanceAfter)).toEqual([7, 3, 3]);

    const layers = await h.admin.query<{ warehouseId: string; remaining: number; unitCost: number }>(
      `SELECT warehouse_id AS "warehouseId", remaining_qty::float AS remaining, unit_cost::float AS "unitCost"
         FROM scm_cost_layers WHERE item_id = $1 ORDER BY warehouse_id, received_at, id`,
      [item],
    );
    const byWh = (wh: string) => layers.rows.filter((l) => l.warehouseId === wh).map((l) => [l.unitCost, l.remaining]);
    expect(byWh(whA)).toEqual([[10, 0], [20, 3]]);
    expect(byWh(whB)).toEqual([[30, 3]]);

    const balances = await h.admin.query<{ onHand: number; value: number }>(
      `SELECT on_hand::float AS "onHand", value::float AS value FROM scm_stock_balances WHERE item_id = $1 ORDER BY warehouse_id`,
      [item],
    );
    expect(balances.rows.map((b) => b.onHand).sort()).toEqual([3, 3]);

    const refused = await h.sql.run((tx) => ledger.post(tx, ctx, [move(whA, -2), move(whA, -2)])).catch((e: { code?: string }) => e);
    expect((refused as { code?: string }).code).toBe('INSUFFICIENT_STOCK');
    const after = await h.admin.query<{ remaining: number }>(`SELECT sum(remaining_qty)::float AS remaining FROM scm_cost_layers WHERE item_id = $1 AND warehouse_id = $2`, [item, whA]);
    expect(after.rows[0]!.remaining).toBe(3);
  });

  it('rejects a bin from another warehouse before writing anything', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    const whA = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'BIN-A', name: 'Bin A' })).id;
    const whB = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'BIN-B', name: 'Bin B' })).id;
    const binOfB = (await h.admin.query<{ id: string }>(`SELECT id FROM scm_locations WHERE warehouse_id = $1 LIMIT 1`, [whB])).rows[0]?.id;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'BIN-1', name: 'Binned', stockUomId: uom, standardCost: 1 })).id;
    if (!binOfB) return;
    const ledger = new StockLedger();
    const ctx = {
      organizationId: h.tenant.organizationId, workspaceId: h.tenant.workspaceId, actor: { type: 'user' as const, id: admin.userId },
      settings: { valuationMethod: 'weighted_average' as const, allowNegativeStock: false },
    };
    const err = await h.sql
      .run((tx) => ledger.post(tx, ctx, [{ itemId: item, warehouseId: whA, locationId: binOfB, bucket: 'on_hand', quantity: 1, unitCost: 1, movementType: 'opening', reasonCode: 'opening', reason: 'x', sourceType: 'test' }]))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ details: { locationId: expect.any(String) } });
    const rows = await h.admin.query(`SELECT 1 FROM scm_stock_ledger WHERE item_id = $1`, [item]);
    expect(rows.rowCount).toBe(0);
  });
});
