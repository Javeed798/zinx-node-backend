import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { StockLedger } from '../../src/supply/ledger.js';
import { classifyAbc, forecastDemand, planItem, stockPolicy } from '../../src/supply/planning/math.js';
import { apportion } from '../../src/supply/services/logistics.service.js';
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

const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

type Seed = { uom: string; warehouse: string; vendor: string; item: (sku: string, extra?: Record<string, unknown>) => Promise<string> };

async function seed(tag: string): Promise<Seed> {
  const { admin } = h.tenant;
  const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
  const warehouse = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: `${tag}-WH`, name: `${tag} store` })).id;
  const vendor = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
    name: `${tag} Supplies`, email: `${tag.toLowerCase()}@supply.test`, taxId: `TAX-${tag}`, bankDetails: { accountNumber: '1', bankName: 'Bank' },
  })).id;
  ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${vendor}/submit`)));
  await h.approveAll(h.tenant, vendor);
  const item = async (sku: string, extra: Record<string, unknown> = {}) =>
    ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: `${tag}-${sku}`, name: `${tag} ${sku}`, stockUomId: uom, standardCost: 5, ...extra })).id;
  return { uom, warehouse, vendor, item };
}

async function approvedPo(s: Seed, lines: { itemId: string; quantity: number; unitPrice: number }[]) {
  const { admin } = h.tenant;
  const po = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), { vendorId: s.vendor, deliveryWarehouseId: s.warehouse, submit: true, lines }));
  await h.approveAll(h.tenant, po.id);
  const detail = ok(await h.api<{ status: string; lines: { id: string; itemId: string }[] }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
  expect(detail.status).toBe('approved');
  return { id: po.id, lines: detail.lines };
}

describe('planning math', () => {
  it('forecasts flat, trending and intermittent demand with sensible models', () => {
    const flat = forecastDemand(Array.from({ length: 26 }, () => 10), 4, 'auto');
    expect(flat.forecast.every((f) => Math.abs(f - 10) < 0.01)).toBe(true);

    const trend = forecastDemand(Array.from({ length: 26 }, (_, i) => 10 + i * 2), 4, 'holt');
    expect(trend.forecast[0]!).toBeGreaterThan(55);

    const sparse = Array.from({ length: 26 }, (_, i) => (i % 4 === 0 ? 8 : 0));
    const croston = forecastDemand(sparse, 4, 'auto');
    expect(croston.forecast[0]!).toBeGreaterThan(0);
    expect(croston.forecast[0]!).toBeLessThan(4);
  });

  it('classifies ABC by cumulative value share and sizes safety stock / EOQ', () => {
    const abc = classifyAbc([{ id: 'a', value: 800 }, { id: 'b', value: 150 }, { id: 'c', value: 50 }], { a: 0.8, b: 0.95 });
    expect([abc.get('a'), abc.get('b'), abc.get('c')]).toEqual(['A', 'B', 'C']);

    const p = stockPolicy({ policy: 'rop', dailyDemand: 10, dailyStd: 2, leadTimeDays: 9, reviewDays: 7, serviceLevel: 0.95, unitCost: 10, orderCost: 50, holdingPct: 20, minOrderQty: 0, orderMultiple: 0, decimals: 0 });
    // SS = 1.645 · 2 · √9 ≈ 9.87 → 10; ROP = 90 + SS; EOQ = √(2·3650·50 / 2) ≈ 427.2 → 428.
    expect(p.safetyStock).toBe(10);
    expect(p.reorderPoint).toBe(100);
    expect(p.eoq).toBe(428);
    expect(p.max).toBe(528);

    const below = planItem({ policy: p, dailyDemand: 10, leadTimeDays: 9, available: 40, onOrder: 0, requested: 0, minOrderQty: 500, orderMultiple: 0, decimals: 0 });
    expect(below.action).toBe('order');
    expect(below.plannedQty).toBe(500);
    expect(below.stockoutInDays).toBe(4);

    const late = planItem({ policy: p, dailyDemand: 10, leadTimeDays: 9, available: 50, onOrder: 500, requested: 0, minOrderQty: 0, orderMultiple: 0, decimals: 0 });
    expect(late.action).toBe('expedite');
  });

  it('apportions landed cost to the cent without drift', () => {
    const parts = apportion(100, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 10);
    expect(parts.sort()).toEqual([33.33, 33.33, 33.34]);
  });
});

describe('demand planning runs', () => {
  it('forecasts from ledger issues, applies policy to the item master and releases a requisition once', async () => {
    const { admin, employee } = h.tenant;
    const s = await seed('PLN');
    const fast = await s.item('FAST', { preferredVendorId: s.vendor, leadTimeDays: 14 });
    const idle = await s.item('IDLE');

    const ledger = new StockLedger();
    const ctx = {
      organizationId: h.tenant.organizationId, workspaceId: h.tenant.workspaceId, actor: { type: 'user' as const, id: admin.userId },
      settings: { valuationMethod: 'weighted_average' as const, allowNegativeStock: false },
    };
    await h.sql.run((tx) => ledger.post(tx, ctx, [{ itemId: fast, warehouseId: s.warehouse, bucket: 'on_hand', quantity: 420, unitCost: 5, movementType: 'opening', reasonCode: 'opening', reason: 'seed', sourceType: 'test', sourceId: randomUUID() }]));
    const issues = Array.from({ length: 20 }, (_, i) => ({
      itemId: fast, warehouseId: s.warehouse, bucket: 'on_hand' as const, quantity: -(i % 2 ? 16 : 24), movementType: 'issue' as const,
      reasonCode: 'issue' as const, reason: 'demand', sourceType: 'test', sourceId: randomUUID(),
    }));
    const posted = await h.sql.run((tx) => ledger.post(tx, ctx, issues));
    // Spread the issues across the last 20 weeks (the ledger is append-only, so backdate with triggers off).
    const client = await h.admin.connect();
    try {
      await client.query(`SET session_replication_role = replica`);
      await client.query(
        `UPDATE scm_stock_ledger l SET occurred_at = now() - make_interval(days => (x.w * 7 + 1)::int)
           FROM unnest($1::uuid[]) WITH ORDINALITY AS x(id, w) WHERE l.id = x.id`,
        [posted.map((p) => p.id)],
      );
    } finally {
      await client.query(`SET session_replication_role = DEFAULT`);
      client.release();
    }

    ok(await h.api(admin, 'PUT', h.ws(h.tenant, '/planning/profiles'), { profiles: [{ itemId: fast, serviceLevel: 0.98, orderCost: 25, minOrderQty: 50 }] }));
    expect((await h.api(employee, 'POST', h.ws(h.tenant, '/planning/runs'), {})).status).toBe(403);

    const run = ok(await h.api<{ id: string; itemCount: number }>(admin, 'POST', h.ws(h.tenant, '/planning/runs'), { itemIds: [fast, idle] }));
    expect(run.itemCount).toBe(2);
    const latest = ok(await h.api<{ run: { id: string }; results: { items: { itemId: string; action: string; avgDailyDemand: number; safetyStock: number; reorderPoint: number; plannedQty: number; abcClass: string; vendorId: string | null }[] } }>(
      admin, 'GET', h.ws(h.tenant, '/planning/runs/latest'),
    ));
    expect(latest.run.id).toBe(run.id);
    const row = latest.results.items.find((r) => r.itemId === fast)!;
    const quiet = latest.results.items.find((r) => r.itemId === idle)!;
    expect(row.avgDailyDemand).toBeGreaterThan(1.5);
    expect(row.safetyStock).toBeGreaterThan(0);
    expect(row.reorderPoint).toBeGreaterThan(row.safetyStock);
    expect(row.abcClass).toBe('A');
    expect(quiet.action).toBe('no_demand');

    const analysis = ok(await h.api<{ cells: unknown[]; curve: unknown[] }>(admin, 'GET', h.ws(h.tenant, `/planning/runs/${run.id}/analysis`)));
    expect(analysis.cells.length).toBeGreaterThan(0);
    expect(analysis.curve.length).toBe(1);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/planning/runs/${run.id}/apply`), { itemIds: [fast] }));
    const item = ok(await h.api<{ reorderLevel: number }>(admin, 'GET', h.ws(h.tenant, `/items/${fast}`)));
    expect(item.reorderLevel).toBe(row.reorderPoint);

    // 20 left against ~40/week over a 14-day lead time: below the reorder point.
    expect(row.action).toBe('order');
    expect(row.plannedQty).toBeGreaterThanOrEqual(50);
    expect(row.vendorId).toBe(s.vendor);
    const rel = ok(await h.api<{ requisitions: { id: string }[] }>(admin, 'POST', h.ws(h.tenant, `/planning/runs/${run.id}/release`), { itemIds: [fast] }));
    expect(rel.requisitions).toHaveLength(1);
    const again = await h.api(admin, 'POST', h.ws(h.tenant, `/planning/runs/${run.id}/release`), { itemIds: [fast] });
    expect(again.status).toBe(409);

    // Another run makes this one stale: applying old numbers is refused.
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/planning/runs'), { itemIds: [fast] }));
    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/planning/runs/${run.id}/apply`), { itemIds: [fast] })).status).toBe(409);

    // Tenant isolation: the other organization cannot read this run.
    expect((await h.api(h.other.admin, 'GET', h.ws(h.other, `/planning/runs/${run.id}`))).status).toBe(404);
  });
});

describe('strategic sourcing', () => {
  it('refuses overlapping active price lists and quotes the best tiered offer', async () => {
    const { admin } = h.tenant;
    const s = await seed('SRC');
    const item = await s.item('BOLT');
    const make = (name: string, from: string, to: string | null, lines: { itemId: string; minQty: number; unitPrice: number }[]) =>
      h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/price-lists'), { vendorId: s.vendor, name, validFrom: from, validTo: to, lines });

    const first = ok(await make('2026 list', iso(-10), iso(60), [{ itemId: item, minQty: 0, unitPrice: 10 }, { itemId: item, minQty: 100, unitPrice: 8 }]));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/price-lists/${first.id}/activate`)));
    const overlap = ok(await make('Overlap', iso(30), null, [{ itemId: item, minQty: 0, unitPrice: 9 }]));
    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/price-lists/${overlap.id}/activate`))).status).toBe(409);

    const small = ok(await h.api<{ best: { netPrice: number } | null }>(admin, 'GET', h.ws(h.tenant, `/price-lists/offers?itemId=${item}&quantity=10`)));
    const bulk = ok(await h.api<{ best: { netPrice: number } | null }>(admin, 'GET', h.ws(h.tenant, `/price-lists/offers?itemId=${item}&quantity=150`)));
    expect(small.best?.netPrice).toBe(10);
    expect(bulk.best?.netPrice).toBe(8);
    expect((await h.api(h.other.admin, 'GET', h.ws(h.other, `/price-lists/${first.id}`))).status).toBe(404);
  });

  it('releases POs against a blanket agreement within its commitment only', async () => {
    const { admin } = h.tenant;
    const s = await seed('BPA');
    const item = await s.item('PAPER');
    const created = ok(await h.api<{ id: string; status: string }>(admin, 'POST', h.ws(h.tenant, '/agreements'), {
      vendorId: s.vendor, title: 'Paper supply 2026', startDate: iso(-1), endDate: iso(365), deliveryWarehouseId: s.warehouse, submit: true,
      lines: [{ itemId: item, unitPrice: 4, committedQty: 100, minReleaseQty: 10 }],
    }));
    await h.approveAll(h.tenant, created.id);
    const bpa = ok(await h.api<{ status: string; lines: { id: string; remainingQty: number }[] }>(admin, 'GET', h.ws(h.tenant, `/agreements/${created.id}`)));
    expect(bpa.status).toBe('active');
    const line = bpa.lines[0]!.id;

    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/agreements/${created.id}/release`), { lines: [{ agreementLineId: line, quantity: 5 }] })).status).toBe(422);
    const r1 = ok(await h.api<{ poId: string; amount: number }>(admin, 'POST', h.ws(h.tenant, `/agreements/${created.id}/release`), { lines: [{ agreementLineId: line, quantity: 60 }] }));
    expect(r1.amount).toBe(240);
    const po = ok(await h.api<{ lines: { unitPrice: number }[] }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${r1.poId}`)));
    expect(po.lines[0]!.unitPrice).toBe(4);

    const over = await h.api(admin, 'POST', h.ws(h.tenant, `/agreements/${created.id}/release`), { lines: [{ agreementLineId: line, quantity: 50 }] });
    expect(over.status).toBeGreaterThanOrEqual(400);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/agreements/${created.id}/release`), { lines: [{ agreementLineId: line, quantity: 40 }] }));
    const after = ok(await h.api<{ lines: { remainingQty: number }[]; releasedValue: number }>(admin, 'GET', h.ws(h.tenant, `/agreements/${created.id}`)));
    expect(after.lines[0]!.remainingQty).toBe(0);
    expect(after.releasedValue).toBe(400);

    const offers = ok(await h.api<{ best: { source: string } | null }>(admin, 'GET', h.ws(h.tenant, `/price-lists/offers?itemId=${item}&quantity=1`)));
    expect(offers.best).toBeNull();
  });
});

describe('inbound logistics', () => {
  it('tracks an ASN, refuses over-shipment and receives it atomically into a GRN', async () => {
    const { admin } = h.tenant;
    const s = await seed('ASN');
    const item = await s.item('PUMP');
    const po = await approvedPo(s, [{ itemId: item, quantity: 10, unitPrice: 50 }]);
    const poLine = po.lines[0]!.id;

    const tooMany = await h.api(admin, 'POST', h.ws(h.tenant, '/shipments'), { poId: po.id, lines: [{ poLineId: poLine, quantity: 11 }] });
    expect(tooMany.status).toBeGreaterThanOrEqual(400);

    const asn = ok(await h.api<{ id: string; number: string }>(admin, 'POST', h.ws(h.tenant, '/shipments'), {
      poId: po.id, carrier: 'DHL', trackingNo: 'TRK-1', eta: iso(3), lines: [{ poLineId: poLine, quantity: 6 }],
    }));
    const rest = await h.api(admin, 'POST', h.ws(h.tenant, '/shipments'), { poId: po.id, lines: [{ poLineId: poLine, quantity: 5 }] });
    expect(rest.status).toBeGreaterThanOrEqual(400);
    const shippable = ok(await h.api<{ lines: { shippableQty: number }[] }>(admin, 'GET', h.ws(h.tenant, `/shipments/shippable/${po.id}`)));
    expect(shippable.lines[0]!.shippableQty).toBe(4);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/shipments/${asn.id}/events`), { status: 'in_transit', location: 'Hub' }));
    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/shipments/${asn.id}/events`), { status: 'shipped' })).status).toBe(409);

    const received = ok(await h.api<{ grnId: string }>(admin, 'POST', h.ws(h.tenant, `/shipments/${asn.id}/receive`), { requireInspection: false }));
    const detail = ok(await h.api<{ status: string; grnId: string }>(admin, 'GET', h.ws(h.tenant, `/shipments/${asn.id}`)));
    expect(detail.status).toBe('received');
    expect(detail.grnId).toBe(received.grnId);
    const bal = await h.admin.query<{ q: number }>(`SELECT coalesce(sum(on_hand), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1`, [item]);
    expect(bal.rows[0]!.q).toBe(6);
    const poAfter = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
    expect(poAfter.status).toBe('partially_received');

    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/shipments/${asn.id}/receive`), {})).status).toBe(409);
    expect((await h.api(h.other.admin, 'GET', h.ws(h.other, `/shipments/${asn.id}`))).status).toBe(404);
  });

  it('lets a supplier post ASNs only against its own POs from the vendor portal', async () => {
    const { admin, employee } = h.tenant;
    const mine = await seed('VPA');
    const theirs = await seed('VPB');
    const item = await mine.item('KIT');
    const own = await approvedPo(mine, [{ itemId: item, quantity: 5, unitPrice: 20 }]);
    const foreign = await approvedPo(theirs, [{ itemId: item, quantity: 5, unitPrice: 20 }]);
    await h.admin.query(
      `INSERT INTO scm_vendor_users (id, workspace_id, vendor_id, user_id, email, name, role, status) VALUES ($1,$2,$3,$4,'ship@vpa.test','Shipper','logistics','active')`,
      [randomUUID(), h.tenant.workspaceId, mine.vendor, employee.userId],
    );
    const portal = (vendorId: string, path: string) => `/api/v1/vendor-portal/${vendorId}/${path}`;

    expect((await h.api(employee, 'GET', portal(mine.vendor, `orders/${foreign.id}/shippable`))).status).toBe(404);
    expect((await h.api(employee, 'POST', portal(mine.vendor, 'shipments'), { poId: foreign.id, lines: [{ poLineId: foreign.lines[0]!.id, quantity: 1 }] })).status).toBe(404);
    expect((await h.api(employee, 'GET', portal(theirs.vendor, 'shipments'))).status).toBe(404);

    const asn = ok(await h.api<{ id: string }>(employee, 'POST', portal(mine.vendor, 'shipments'), { poId: own.id, carrier: 'UPS', lines: [{ poLineId: own.lines[0]!.id, quantity: 5 }] }));
    const staffView = ok(await h.api<{ source: string; status: string }>(admin, 'GET', h.ws(h.tenant, `/shipments/${asn.id}`)));
    expect(staffView).toMatchObject({ source: 'portal', status: 'shipped' });
    expect((await h.api(employee, 'POST', portal(mine.vendor, `shipments/${asn.id}/events`), { status: 'arrived' })).status).toBe(409);
    ok(await h.api(employee, 'POST', portal(mine.vendor, `shipments/${asn.id}/events`), { status: 'in_transit', location: 'Hub' }));
    const listed = ok(await h.api<{ items: { id: string }[] }>(employee, 'GET', portal(mine.vendor, 'shipments')));
    expect(listed.items.map((s) => s.id)).toEqual([asn.id]);
    expect((await h.api(h.other.employee, 'GET', portal(mine.vendor, `shipments/${asn.id}`))).status).toBe(404);
  });

  it('capitalizes landed cost into stock value and keeps allocations immutable', async () => {
    const { admin } = h.tenant;
    const s = await seed('LCV');
    const a = await s.item('A');
    const b = await s.item('B');
    const po = await approvedPo(s, [{ itemId: a, quantity: 10, unitPrice: 10 }, { itemId: b, quantity: 10, unitPrice: 30 }]);
    const grn = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/receipts'), {
      poId: po.id, requireInspection: false, lines: po.lines.map((l) => ({ poLineId: l.id, receivedQty: 10 })),
    }));
    const value = async (itemId: string) =>
      (await h.admin.query<{ v: number }>(`SELECT coalesce(sum(value), 0)::float AS v FROM scm_stock_balances WHERE item_id = $1`, [itemId])).rows[0]!.v;
    expect(await value(a)).toBe(100);
    expect(await value(b)).toBe(300);

    const lc = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/landed-costs'), {
      description: 'Sea freight + duty', allocationMethod: 'value', grnIds: [grn.id],
      charges: [{ chargeType: 'freight', amount: 60 }, { chargeType: 'duty', amount: 20 }],
    }));
    const posted = ok(await h.api<{ status: string; capitalizedAmount: number }>(admin, 'POST', h.ws(h.tenant, `/landed-costs/${lc.id}/post`)));
    expect(posted.status).toBe('posted');
    expect(posted.capitalizedAmount).toBe(80);
    expect(await value(a)).toBe(120);
    expect(await value(b)).toBe(360);
    const avg = await h.admin.query<{ c: number }>(`SELECT average_cost::float AS c FROM scm_items WHERE id = $1`, [b]);
    expect(avg.rows[0]!.c).toBe(36);

    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/landed-costs/${lc.id}/post`))).status).toBe(409);
    const tamper = await h.admin.query(`UPDATE scm_landed_cost_allocations SET amount = 0 WHERE landed_cost_id = $1`, [lc.id]).catch((e: Error) => e);
    expect(tamper).toBeInstanceOf(Error);
  });
});
