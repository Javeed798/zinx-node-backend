import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
const s: Record<string, string> = {};
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}
async function onHand(itemId: string, warehouseId: string) {
  const rows = await h.admin.query<{ q: number }>(
    `SELECT coalesce(sum(on_hand), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1 AND warehouse_id = $2`,
    [itemId, warehouseId],
  );
  return rows.rows[0]?.q ?? 0;
}
async function adjust(lines: { itemId: string; qtyDelta: number; unitCost?: number }[], reasonCode = 'opening') {
  const adj = ok(await h.api<{ id: string }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/adjustments'), {
    warehouseId: s.main, reasonCode, reason: 'Test movement', submit: true, lines,
  }));
  await h.approveAll(h.tenant, adj.id);
}

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  s.ea = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/uoms'), { code: 'PCX', name: 'Piece' })).id;
  s.box = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/uoms'), { code: 'CTX', name: 'Carton' })).id;
  s.main = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'INV-MAIN', name: 'Main', isDefault: true })).id;
  s.store = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'INV-SHOP', name: 'Shop floor store' })).id;
  const item = async (sku: string, standardCost: number) =>
    ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku, name: sku, stockUomId: s.ea, standardCost })).id;
  s.a = await item('INV-A', 5);
  s.b = await item('INV-B', 1);
  s.kit = await item('INV-KIT', 0);
  await adjust([{ itemId: s.a, qtyDelta: 10, unitCost: 5 }, { itemId: s.b, qtyDelta: 20, unitCost: 1 }]);
  await adjust([{ itemId: s.a, qtyDelta: -3 }], 'damage');
  expect(await onHand(s.a, s.main)).toBe(7);
}, 120_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('inventory control', () => {
  it('builds a stock card with running balance and values stock as of a date', async () => {
    const { admin } = h.tenant;
    const card = ok(await h.api<{ opening: { qty: number }; totals: { inQty: number; outQty: number }; closing: { qty: number; value: number }; items: unknown[] }>(
      admin, 'GET', h.ws(h.tenant, `/stock-card?itemId=${s.a}&from=${today}&to=${today}`),
    ));
    expect(card.opening.qty).toBe(0);
    expect(card.totals).toMatchObject({ inQty: 10, outQty: 3 });
    expect(card.closing).toMatchObject({ qty: 7, value: 35 });
    expect(card.items).toHaveLength(2);

    const now = ok(await h.api<{ totalValue: number; items: { itemId?: string; qty: number }[] }>(admin, 'GET', h.ws(h.tenant, `/valuation?asOf=${today}`)));
    expect(now.totalValue).toBe(55);
    const before = ok(await h.api<{ totalValue: number }>(admin, 'GET', h.ws(h.tenant, `/valuation?asOf=${yesterday}`)));
    expect(before.totalValue).toBe(0);
    const byWarehouse = ok(await h.api<{ items: { qty: number }[] }>(admin, 'GET', h.ws(h.tenant, `/valuation?asOf=${today}&groupBy=warehouse`)));
    expect(byWarehouse.items).toHaveLength(1);

    const hidden = await h.api(h.tenant.employee, 'GET', h.ws(h.tenant, `/valuation?asOf=${today}`));
    expect(hidden.status).toBe(403);
  });

  it('reports stock health: ageing, expiry and dead stock', async () => {
    const { admin } = h.tenant;
    const aging = ok(await h.api<{ items: { itemId: string }[] }>(admin, 'GET', h.ws(h.tenant, '/stock-health/aging')));
    expect(aging.items.map((i) => i.itemId)).toEqual(expect.arrayContaining([s.a, s.b]));
    ok(await h.api(admin, 'GET', h.ws(h.tenant, '/stock-health/expiry?days=30')));
    const movement = ok(await h.api<{ stats: { dead: number; slow: number; active: number } }>(admin, 'GET', h.ws(h.tenant, '/stock-health/movement?status=all')));
    expect(movement.stats.dead + movement.stats.slow + movement.stats.active).toBeGreaterThanOrEqual(2);
  });

  it('runs an ABC cycle-count program and scores accuracy from posted counts', async () => {
    const { admin } = h.tenant;
    const program = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/cycle-programs'), { warehouseId: s.main, blind: false }));
    expect((await h.api(admin, 'POST', h.ws(h.tenant, '/cycle-programs'), { warehouseId: s.main })).status).toBe(409);
    expect((await h.api(admin, 'PATCH', h.ws(h.tenant, `/cycle-programs/${program.id}`), { aShare: 90, bShare: 20 })).status).toBe(422);

    const due = ok(await h.api<{ items: { itemId: string; abc: string }[] }>(admin, 'GET', h.ws(h.tenant, `/cycle-programs/${program.id}/due`)));
    expect(due.items.map((i) => i.itemId)).toEqual(expect.arrayContaining([s.a, s.b]));

    const run = ok(await h.api<{ created: boolean; countId: string; lines: number }>(admin, 'POST', h.ws(h.tenant, `/cycle-programs/${program.id}/run`)));
    expect(run.created).toBe(true);
    expect(run.lines).toBeGreaterThanOrEqual(2);
    const again = ok(await h.api<{ created: boolean }>(admin, 'POST', h.ws(h.tenant, `/cycle-programs/${program.id}/run`)));
    expect(again.created).toBe(false);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/counts/${run.countId}/record`), { lines: [{ itemId: s.a, countedQty: 6 }, { itemId: s.b, countedQty: 20 }] }));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/counts/${run.countId}/submit`)));
    await h.approveAll(h.tenant, run.countId);
    let count = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/counts/${run.countId}`)));
    if (count.status !== 'posted') count = ok(await h.api<{ status: string }>(admin, 'POST', h.ws(h.tenant, `/counts/${run.countId}/post`)));
    expect(count.status).toBe('posted');
    expect(await onHand(s.a, s.main)).toBe(6);

    const acc = ok(await h.api<{ summary: { lines: number; exactPct: number }; offenders: { itemId: string }[] }>(admin, 'GET', h.ws(h.tenant, `/cycle-programs/${program.id}/accuracy`)));
    expect(acc.summary.lines).toBeGreaterThanOrEqual(2);
    expect(acc.summary.exactPct).toBeLessThan(100);
    expect(acc.offenders.map((o) => o.itemId)).toContain(s.a);
  });

  it('suggests putaway bins from rules and capacity', async () => {
    const { admin } = h.tenant;
    const loc = async (body: Record<string, unknown>) => ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, `/warehouses/${s.main}/locations`), body)).id;
    const zone = await loc({ kind: 'zone', code: 'Z-FAST' });
    const small = await loc({ kind: 'bin', code: 'Z-FAST-01', parentId: zone, capacity: 5 });
    const large = await loc({ kind: 'bin', code: 'Z-FAST-02', parentId: zone, capacity: 100 });
    expect((await h.api(admin, 'POST', h.ws(h.tenant, '/putaway-rules'), {
      warehouseId: s.main, name: 'Both', itemId: s.b, categoryId: s.a, targetLocationId: zone,
    })).status).toBe(422);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/putaway-rules'), { warehouseId: s.main, name: 'Fast movers', itemId: s.b, targetLocationId: zone, strategy: 'empty_bin' }));

    const suggestion = ok(await h.api<{ recommended: { locationId: string } | null; candidates: { locationId: string; fits: boolean }[]; rulesApplied: number }>(
      admin, 'GET', h.ws(h.tenant, `/putaway-suggestions?warehouseId=${s.main}&itemId=${s.b}&quantity=10`),
    ));
    expect(suggestion.rulesApplied).toBe(1);
    expect(suggestion.recommended?.locationId).toBe(large);
    expect(suggestion.candidates.find((c) => c.locationId === small)?.fits).toBe(false);
    ok(await h.api(admin, 'GET', h.ws(h.tenant, `/bin-utilization?warehouseId=${s.main}`)));
  });

  it('raises one draft transfer per route when a min/max rule triggers, and does not double-raise', async () => {
    const { admin } = h.tenant;
    expect((await h.api(admin, 'POST', h.ws(h.tenant, '/internal-replenishment'), {
      warehouseId: s.store, sourceWarehouseId: s.store, itemId: s.b, minQty: 5, maxQty: 12,
    })).status).toBe(422);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/internal-replenishment'), { warehouseId: s.store, sourceWarehouseId: s.main, itemId: s.b, minQty: 5, maxQty: 12 }));
    const rules = ok(await h.api<{ items: { triggered: boolean; quantity: number }[] }>(admin, 'GET', h.ws(h.tenant, '/internal-replenishment')));
    expect(rules.items[0]).toMatchObject({ triggered: true, quantity: 12 });

    const run = ok(await h.api<{ created: { id: string; lines: number }[] }>(admin, 'POST', h.ws(h.tenant, '/internal-replenishment/run'), {}));
    expect(run.created).toHaveLength(1);
    const transfer = await h.admin.query<{ origin: string; status: string; qty: number }>(
      `SELECT t.origin, t.status, l.requested_qty::float AS qty FROM scm_stock_transfers t JOIN scm_stock_transfer_lines l ON l.transfer_id = t.id WHERE t.id = $1`,
      [run.created[0]!.id],
    );
    expect(transfer.rows[0]).toEqual({ origin: 'replenishment', status: 'draft', qty: 12 });
    expect(await onHand(s.b, s.store)).toBe(0);

    const rerun = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, '/internal-replenishment/run'), {}));
    expect(rerun.created).toHaveLength(0);
  });

  it('converts units along item and workspace conversions and generates a variant matrix', async () => {
    const { admin } = h.tenant;
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/uom-conversions'), { itemId: s.a, fromUomId: s.box, toUomId: s.ea, factor: 12 }));
    const conv = ok(await h.api<{ result: number }>(admin, 'GET', h.ws(h.tenant, `/uom-convert?itemId=${s.a}&fromUomId=${s.ea}&toUomId=${s.box}&quantity=24`)));
    expect(conv.result).toBe(2);
    const units = ok(await h.api<{ conversions: unknown[] }>(admin, 'GET', h.ws(h.tenant, `/items/${s.a}/units`)));
    expect(units.conversions.length).toBeGreaterThan(0);

    const matrix = { attributes: [{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Red'] }] };
    const dry = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, `/items/${s.a}/variant-matrix`), { ...matrix, dryRun: true }));
    expect(dry.created).toHaveLength(2);
    expect((await h.admin.query(`SELECT 1 FROM scm_item_variants WHERE item_id = $1`, [s.a])).rowCount).toBe(0);
    const made = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, `/items/${s.a}/variant-matrix`), matrix));
    expect(made.created).toHaveLength(2);
    const repeat = ok(await h.api<{ created: unknown[]; skipped: unknown[] }>(admin, 'POST', h.ws(h.tenant, `/items/${s.a}/variant-matrix`), matrix));
    expect(repeat.created).toHaveLength(0);
    expect(repeat.skipped).toHaveLength(2);
  });

  it('assembles and disassembles kits through the ledger at component cost', async () => {
    const { admin, employee } = h.tenant;
    expect((await h.api(admin, 'POST', h.ws(h.tenant, '/kits'), { itemId: s.kit, components: [{ itemId: s.kit, quantity: 1 }] })).status).toBe(422);
    const kit = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/kits'), {
      itemId: s.kit, name: 'Starter pack', components: [{ itemId: s.a, quantity: 1 }, { itemId: s.b, quantity: 2 }],
    }));
    const tooMany = await h.api(admin, 'POST', h.ws(h.tenant, '/kit-builds'), { kitId: kit.id, kind: 'assemble', warehouseId: s.main, quantity: 50 });
    expect([409, 422]).toContain(tooMany.status);
    expect(await onHand(s.a, s.main)).toBe(6);

    const built = ok(await h.api<{ totalValue: number }>(admin, 'POST', h.ws(h.tenant, '/kit-builds'), { kitId: kit.id, kind: 'assemble', warehouseId: s.main, quantity: 2 }));
    expect(built.totalValue).toBe(14);
    expect(await onHand(s.kit, s.main)).toBe(2);
    expect(await onHand(s.a, s.main)).toBe(4);
    expect(await onHand(s.b, s.main)).toBe(16);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/kit-builds'), { kitId: kit.id, kind: 'disassemble', warehouseId: s.main, quantity: 1 }));
    expect(await onHand(s.kit, s.main)).toBe(1);
    expect(await onHand(s.a, s.main)).toBe(5);
    expect(await onHand(s.b, s.main)).toBe(18);
    const value = await h.admin.query<{ v: number }>(`SELECT coalesce(sum(total_value), 0)::float AS v FROM scm_stock_ledger WHERE item_id = $1 AND bucket = 'on_hand'`, [s.kit]);
    expect(value.rows[0]?.v).toBe(7);

    const denied = await h.api(employee, 'POST', h.ws(h.tenant, '/kit-builds'), { kitId: kit.id, kind: 'assemble', warehouseId: s.main, quantity: 1 });
    expect(denied.status).toBe(403);
    const foreign = await h.api(h.other.admin, 'GET', h.ws(h.other, `/kits/${kit.id}`));
    expect(foreign.status).toBe(404);
  });
});
