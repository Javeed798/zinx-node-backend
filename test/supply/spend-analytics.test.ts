import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
const state: Record<string, string> = {};

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

type Spend = {
  summary: { total: number; orders: number; vendors: number; underManagementPct: number; unmanaged: number; changePct: number | null; priorTotal: number };
  channels: { channel: string; amount: number; orders: number }[];
  concentration: { coreVendors: number; tailVendors: number; top5Share: number; hhi: number };
  byVendor: { id: string; amount: number; share: number; tail: boolean }[];
  byCategory: { id: string | null; amount: number }[];
  priceOpportunities: { itemId: string; opportunity: number; minUnit: number; maxUnit: number; vendors: number; bestVendor: string }[];
  trend: { month: string; total: number }[];
};

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  const uoms = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms')));
  const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'SP', name: 'Spend store', isDefault: true }));
  const category = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/categories'), { code: 'FAST', name: 'Fasteners' }));
  const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), {
    sku: 'SP-NUT', name: 'Hex nut', stockUomId: uoms.items[0]!.id, categoryId: category.id, standardCost: 2,
  }));
  const vendor = async (name: string, tax: string) => {
    const v = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
      name, email: `${tax.toLowerCase()}@supply.test`, taxId: tax, bankDetails: { accountNumber: '1', bankName: 'Bank' },
    }));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${v.id}/submit`)));
    await h.approveAll(h.tenant, v.id);
    return v.id;
  };
  const contracted = await vendor('Nut Contract Co', 'TAX-SPA');
  const spot = await vendor('Spot Nuts Ltd', 'TAX-SPB');

  const contract = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/contracts'), {
    title: 'Fastener supply agreement', contractType: 'purchase', vendorId: contracted, startDate: '2020-01-01', value: 10_000,
  }));
  ok(await h.api(admin, 'POST', h.ws(h.tenant, `/contracts/${contract.id}/submit`)));
  await h.approveAll(h.tenant, contract.id);

  const order = async (vendorId: string, quantity: number, unitPrice: number) => {
    const po = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), {
      vendorId, deliveryWarehouseId: wh.id, submit: true, lines: [{ itemId: item.id, quantity, unitPrice, taxRate: 0 }],
    }));
    await h.approveAll(h.tenant, po.id);
    return po.id;
  };
  await order(contracted, 100, 2);
  await order(spot, 50, 3);
  // A draft order never commits spend.
  ok(await h.api(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), { vendorId: spot, deliveryWarehouseId: wh.id, lines: [{ itemId: item.id, quantity: 999, unitPrice: 9 }] }));
  Object.assign(state, { item: item.id, category: category.id, contracted, spot });
}, 120_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('spend analytics', () => {
  it('totals committed spend by buying channel and flags maverick spend', async () => {
    const s = ok(await h.api<Spend>(h.tenant.admin, 'GET', h.ws(h.tenant, '/spend-analytics')));
    expect(s.summary).toMatchObject({ total: 350, orders: 2, vendors: 2, unmanaged: 150, priorTotal: 0, changePct: null });
    expect(s.summary.underManagementPct).toBeCloseTo(57.1, 1);
    expect(s.channels.find((c) => c.channel === 'contract')).toMatchObject({ amount: 200, orders: 1 });
    expect(s.channels.find((c) => c.channel === 'unmanaged')).toMatchObject({ amount: 150, orders: 1 });
    expect(s.trend.reduce((sum, t) => sum + t.total, 0)).toBe(350);
    expect(s.byCategory).toEqual([expect.objectContaining({ id: state.category, amount: 350 })]);
  });

  it('measures vendor concentration and tail spend', async () => {
    const s = ok(await h.api<Spend>(h.tenant.admin, 'GET', h.ws(h.tenant, '/spend-analytics?corePct=50')));
    expect(s.byVendor.map((v) => v.id)).toEqual([state.contracted, state.spot]);
    expect(s.byVendor[0]).toMatchObject({ amount: 200, tail: false });
    expect(s.byVendor[1]).toMatchObject({ amount: 150, tail: true });
    expect(s.concentration).toMatchObject({ coreVendors: 1, tailVendors: 1, top5Share: 100 });
    // (57.14² + 42.86²) rounded.
    expect(s.concentration.hhi).toBe(5102);
  });

  it('prices the saving from buying every unit at the best price paid', async () => {
    const s = ok(await h.api<Spend>(h.tenant.admin, 'GET', h.ws(h.tenant, '/spend-analytics')));
    const nut = s.priceOpportunities.find((p) => p.itemId === state.item)!;
    expect(nut).toMatchObject({ minUnit: 2, maxUnit: 3, vendors: 2, opportunity: 50, bestVendor: 'Nut Contract Co' });
  });

  it('filters by vendor and drills through to the PO lines', async () => {
    const { admin } = h.tenant;
    const s = ok(await h.api<Spend>(admin, 'GET', h.ws(h.tenant, `/spend-analytics?vendorId=${state.spot}`)));
    expect(s.summary.total).toBe(150);
    const lines = ok(await h.api<{ total: number; amount: number; rows: { channel: string; amount: number; quantity: number; unitPrice: number; vendor: string }[] }>(
      admin, 'GET', h.ws(h.tenant, '/spend-analytics/lines?channel=unmanaged'),
    ));
    expect(lines).toMatchObject({ total: 1, amount: 150 });
    expect(lines.rows[0]).toMatchObject({ channel: 'unmanaged', amount: 150, quantity: 50, unitPrice: 3, vendor: 'Spot Nuts Ltd' });

    const past = ok(await h.api<Spend>(admin, 'GET', h.ws(h.tenant, '/spend-analytics?from=2019-01-01&to=2019-12-31')));
    expect(past.summary.total).toBe(0);
    expect((await h.api(admin, 'GET', h.ws(h.tenant, '/spend-analytics?from=2025-02-01&to=2025-01-01'))).status).toBe(422);
  });

  it('is restricted to cost viewers and isolated per tenant', async () => {
    expect((await h.api(h.tenant.employee, 'GET', h.ws(h.tenant, '/spend-analytics'))).status).toBe(403);
    expect((await h.api(h.other.admin, 'GET', h.ws(h.tenant, '/spend-analytics'))).status).toBeGreaterThanOrEqual(403);
    const theirs = ok(await h.api<Spend>(h.other.admin, 'GET', h.ws(h.other, '/spend-analytics')));
    expect(theirs.summary.total).toBe(0);
    expect(theirs.byVendor).toEqual([]);
  });
});
