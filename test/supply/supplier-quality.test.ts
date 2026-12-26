import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, seedVendorUser } from './harness.js';

let h: Harness;
const state: Record<string, string> = {};

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  const uoms = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms')));
  const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'SQ', name: 'Quality store', isDefault: true }));
  const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'SQ-BOLT', name: 'Bolt', stockUomId: uoms.items[0]!.id, standardCost: 2 }));
  const vendor = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
    name: 'Bolt Works', email: 'bolts@supply.test', taxId: 'TAX-SQ', bankDetails: { accountNumber: '9', bankName: 'Bank' },
  }));
  ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${vendor.id}/submit`)));
  await h.approveAll(h.tenant, vendor.id);
  Object.assign(state, { warehouse: wh.id, item: item.id, vendor: vendor.id });

  const po = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), {
    vendorId: vendor.id, deliveryWarehouseId: wh.id, submit: true, lines: [{ itemId: item.id, quantity: 100, unitPrice: 2 }],
  }));
  await h.approveAll(h.tenant, po.id);
  const detail = ok(await h.api<{ lines: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
  const grn = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/receipts'), {
    poId: po.id, requireInspection: true, lines: [{ poLineId: detail.lines[0]!.id, receivedQty: 100 }],
  }));
  const grnDetail = ok(await h.api<{ lines: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, `/receipts/${grn.id}`)));
  const inspections = ok(await h.api<{ id: string; grnId: string }[]>(admin, 'GET', h.ws(h.tenant, '/inspections?status=pending')));
  const inspection = inspections.find((i) => i.grnId === grn.id)!;
  ok(await h.api(admin, 'POST', h.ws(h.tenant, `/inspections/${inspection.id}`), {
    lines: [{ grnLineId: grnDetail.lines[0]!.id, acceptedQty: 95, rejectedQty: 5, remarks: 'Thread stripped' }],
  }));
  Object.assign(state, { inspection: inspection.id, grnLine: grnDetail.lines[0]!.id });
}, 120_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('supplier quality', () => {
  it('scores the supplier in PPM and lists the rejection as unreported', async () => {
    const dash = ok(await h.api<{ totals: { ppm: number; failedLots: number }; suppliers: { vendorId: string; ppm: number; acceptanceRate: number }[];
      unreported: { inspectionId: string; rejectedQty: number }[] }>(h.tenant.admin, 'GET', h.ws(h.tenant, '/supplier-quality?days=90')));
    const row = dash.suppliers.find((s) => s.vendorId === state.vendor)!;
    expect(row.ppm).toBe(50_000);
    expect(row.acceptanceRate).toBe(95);
    expect(dash.unreported.find((u) => u.inspectionId === state.inspection)?.rejectedQty).toBe(5);
  });

  it('raises a non-conformance with a corrective action request, and refuses a duplicate', async () => {
    const { admin } = h.tenant;
    const out = ok(await h.api<{ ncrs: { id: string }[]; car: { id: string; number: string } }>(admin, 'POST', h.ws(h.tenant, `/inspections/${state.inspection}/ncrs`), {
      severity: 'critical', requestCorrectiveAction: true,
    }));
    expect(out.ncrs).toHaveLength(1);
    expect(out.car).toBeTruthy();
    state.car = out.car.id;

    const again = await h.api(admin, 'POST', h.ws(h.tenant, `/inspections/${state.inspection}/ncrs`), { severity: 'major' });
    expect(again.status).toBe(409);

    const car = ok(await h.api<{ status: string; severity: string; vendorId: string; ncrNumber: string; responseDue: string }>(admin, 'GET', h.ws(h.tenant, `/supplier-cars/${out.car.id}`)));
    expect(car).toMatchObject({ status: 'open', severity: 'critical', vendorId: state.vendor });
    expect(car.ncrNumber).toBeTruthy();
    const dash = ok(await h.api<{ unreported: { inspectionId: string }[] }>(admin, 'GET', h.ws(h.tenant, '/supplier-quality')));
    expect(dash.unreported.some((u) => u.inspectionId === state.inspection)).toBe(false);
  });

  it('walks the request through answer, send-back, acceptance and verification', async () => {
    const { admin } = h.tenant;
    const path = (a: string) => h.ws(h.tenant, `/supplier-cars/${state.car}/${a}`);
    const answer = { rootCause: 'Worn thread rolling die on line 2', containment: 'Sorted all stock in transit', correctiveAction: 'Replaced die and added go/no-go gauge' };

    expect((await h.api(admin, 'POST', path('review'), { accept: true })).status).toBe(409);
    expect((await h.api(admin, 'POST', path('respond'), { ...answer, rootCause: 'short' })).status).toBe(422);
    ok(await h.api(admin, 'POST', path('respond'), answer));
    expect((await h.api(admin, 'POST', path('respond'), answer)).status).toBe(409);

    expect((await h.api(admin, 'POST', path('review'), { accept: false })).status).toBe(422);
    ok(await h.api(admin, 'POST', path('review'), { accept: false, note: 'Show the gauge study' }));
    let car = ok(await h.api<{ status: string; rejections: number }>(admin, 'GET', h.ws(h.tenant, `/supplier-cars/${state.car}`)));
    expect(car).toMatchObject({ status: 'open', rejections: 1 });

    ok(await h.api(admin, 'POST', path('respond'), { ...answer, preventiveAction: 'Die life tracked in PM schedule' }));
    ok(await h.api(admin, 'POST', path('review'), { accept: true }));
    ok(await h.api(admin, 'POST', path('verify'), { effective: true, note: 'Next 3 receipts clean' }));
    car = ok(await h.api<{ status: string; effective: boolean; history: { action: string }[] }>(admin, 'GET', h.ws(h.tenant, `/supplier-cars/${state.car}`)));
    expect(car).toMatchObject({ status: 'closed', effective: true });
    expect((car as unknown as { history: { action: string }[] }).history.map((x) => x.action)).toEqual(['created', 'responded', 'returned', 'responded', 'accepted', 'closed']);
    expect((await h.api(admin, 'POST', path('cancel'), { reason: 'Too late' })).status).toBe(409);
  });

  it('creates a manual request and lists it under active', async () => {
    const { admin } = h.tenant;
    const pastDue = await h.api(admin, 'POST', h.ws(h.tenant, '/supplier-cars'), { vendorId: state.vendor, title: 'Late packaging', responseDue: '2000-01-01' });
    expect(pastDue.status).toBe(422);
    const created = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/supplier-cars'), { vendorId: state.vendor, title: 'Late packaging', severity: 'minor' }));
    const list = ok(await h.api<{ items: { id: string }[]; stats: { open: number } }>(admin, 'GET', h.ws(h.tenant, '/supplier-cars?status=active')));
    expect(list.items.map((c) => c.id)).toContain(created.id);
    expect(list.stats.open).toBeGreaterThanOrEqual(1);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/supplier-cars/${created.id}/cancel`), { reason: 'Raised by mistake' }));
  });

  it('shows the supplier its own scorecard and lets it answer through the portal', async () => {
    const { admin } = h.tenant;
    const supplier = await seedVendorUser(h, h.tenant, state.vendor!);
    const card = ok(await h.api<{ quality: { ppm: number; lots: number; failedLots: number }; rejections: { rejectedQty: number; ncrNumber: string | null }[];
      correctiveActions: { closed: number }; trend: { ppm: number }[] }>(supplier, 'GET', `/api/v1/vendor-portal/${state.vendor}/scorecard?days=90`));
    expect(card.quality).toMatchObject({ ppm: 50_000, lots: 1, failedLots: 1 });
    expect(card.rejections[0]).toMatchObject({ rejectedQty: 5 });
    expect(card.rejections[0]!.ncrNumber).toBeTruthy();
    expect(card.correctiveActions.closed).toBe(1);
    expect(card.trend.at(-1)!.ppm).toBe(50_000);

    const car = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/supplier-cars'), { vendorId: state.vendor, title: 'Packaging crushed in transit' }));
    const list = ok(await h.api<{ id: string; status: string }[]>(supplier, 'GET', `/api/v1/vendor-portal/${state.vendor}/corrective-actions`));
    expect(list.find((c) => c.id === car.id)?.status).toBe('open');
    ok(await h.api(supplier, 'POST', `/api/v1/vendor-portal/${state.vendor}/corrective-actions/${car.id}/respond`, {
      rootCause: 'Pallets stacked three high in the truck', containment: 'Re-sent damaged cartons', correctiveAction: 'Limit stacking to two and add corner boards',
    }));
    const detail = ok(await h.api<{ status: string; respondedVia: string }>(admin, 'GET', h.ws(h.tenant, `/supplier-cars/${car.id}`)));
    expect(detail).toMatchObject({ status: 'responded', respondedVia: 'portal' });

    const rival = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), { name: 'Rival Bolts', email: 'rival@supply.test' }));
    const rivalUser = await seedVendorUser(h, h.tenant, rival.id);
    expect((await h.api(rivalUser, 'GET', `/api/v1/vendor-portal/${state.vendor}/scorecard`)).status).toBe(404);
    const own = ok(await h.api<{ quality: { lots: number }; rejections: unknown[] }>(rivalUser, 'GET', `/api/v1/vendor-portal/${rival.id}/scorecard`));
    expect(own.quality.lots).toBe(0);
    expect(own.rejections).toHaveLength(0);
    expect((await h.api(rivalUser, 'GET', `/api/v1/vendor-portal/${rival.id}/corrective-actions/${car.id}`)).status).toBe(404);
  });

  it('keeps requests inside the tenant and away from users without access', async () => {
    expect((await h.api(h.other.admin, 'GET', h.ws(h.other, `/supplier-cars/${state.car}`))).status).toBe(404);
    expect((await h.api(h.other.admin, 'POST', h.ws(h.other, '/supplier-cars'), { vendorId: state.vendor, title: 'Cross-tenant' })).status).toBe(422);
    expect((await h.api(h.tenant.employee, 'GET', h.ws(h.tenant, '/supplier-quality'))).status).toBe(403);
  });
});
