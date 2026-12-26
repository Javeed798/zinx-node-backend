import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let rep: TestUser;
let picker: TestUser;
let keeper: TestUser;
let companyId: string;
let warehouseId: string;
let uomId: string;
const bins: Record<string, string> = {};

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;
const scm = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;
const approvals = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/approvals${rest}`;

const tag = `${Date.now() % 1_000_000}`;
let counter = 0;

type Wave = {
  id: string; number: string; status: string;
  deliveries: { id: string; number: string; orderId: string; stage: string; status: string; lines: { id: string; quantity: number }[] }[];
  tasks: { id: string; seq: number; deliveryId: string; locationCode: string | null; quantity: number; pickedQty: number; status: string }[];
  progress: { tasks: number; done: number; units: number; picked: number; short: number };
};

async function item() {
  const res = await h.as(h.admin).post(scm('/items'), { sku: `E2E-OB-${tag}-${++counter}`, name: `E2E OB item ${counter}`, stockUomId: uomId, standardCost: 4 });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function stock(itemId: string, quantity: number, locationId: string | null = null) {
  const res = await h.as(keeper).post(scm('/adjustments'), {
    warehouseId, reasonCode: 'opening', reason: 'E2E opening', submit: true, lines: [{ itemId, qtyDelta: quantity, unitCost: 4, locationId }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const request = (await h.db.query<{ id: string; status: string }>(
    `SELECT id, status FROM core_approval_requests WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [res.body.id])).rows[0];
  if (request?.status === 'pending') {
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'approve' })).status).toBe(200);
  }
}

async function order(itemId: string, quantity: number, extra: Record<string, unknown> = {}) {
  const res = await h.as(rep).post(sls('/orders'), { companyId, warehouseId, lines: [{ itemId, quantity, unitPrice: 10 }], confirm: true, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; number: string };
}

const balance = async (itemId: string, bucket: 'on_hand' | 'reserved', locationId?: string) =>
  Number((await h.db.query<{ q: string }>(
    `SELECT coalesce(sum(${bucket}), 0)::text AS q FROM scm_stock_balances WHERE item_id = $1 AND ($2::uuid IS NULL OR location_id = $2)`,
    [itemId, locationId ?? null])).rows[0]!.q);
const ledger = async (itemId: string, bucket: string) =>
  Number((await h.db.query<{ q: string }>(`SELECT coalesce(sum(quantity), 0)::text AS q FROM scm_stock_ledger WHERE item_id = $1 AND bucket = $2`, [itemId, bucket])).rows[0]!.q);

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [ws]);
  }
  rep = await h.seedUser({ label: 'ob-rep', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  picker = await h.seedUser({ label: 'ob-picker', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  keeper = await h.seedUser({ label: 'ob-keeper', roles: ['inventory-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: `E2E OB Customer ${tag}` });
  expect(company.status).toBe(201);
  companyId = company.body.id;
  const uom = await h.as(h.admin).post(scm('/uoms'), { code: `OB${tag}`.slice(0, 10), name: 'E2E OB each' });
  expect(uom.status).toBe(201);
  uomId = uom.body.id;
  const wh = await h.as(h.admin).post(scm('/warehouses'), { code: `OB-${tag}`, name: 'E2E OB Warehouse' });
  expect(wh.status).toBe(201);
  warehouseId = wh.body.id;
  for (const code of ['B-02', 'A-01']) {
    const loc = await h.as(h.admin).post(scm(`/warehouses/${warehouseId}/locations`), { code, kind: 'bin' });
    expect(loc.status, JSON.stringify(loc.body)).toBe(201);
    bins[code] = loc.body.id;
  }
});

afterAll(async () => {
  await h?.close();
});

describe('warehouse outbound', () => {
  const s: Record<string, string> = {};

  it('releases a wave: holds stock and lays out picks in bin order without moving stock', async () => {
    const itemId = await item();
    s.item = itemId;
    await stock(itemId, 4, bins['B-02']!);
    await stock(itemId, 6, bins['A-01']!);
    const normal = await order(itemId, 7);
    const urgent = await order(itemId, 2, { priority: 2 });
    Object.assign(s, { normal: normal.id, urgent: urgent.id });

    const cands = await h.as(picker).get(sls(`/waves/candidates?warehouseId=${warehouseId}`));
    expect(cands.status, JSON.stringify(cands.body)).toBe(200);
    const ids = cands.body.orders.map((o: { id: string }) => o.id);
    expect(ids.indexOf(urgent.id)).toBeLessThan(ids.indexOf(normal.id));

    const res = await h.as(picker).post(sls('/waves'), { warehouseId, orderIds: [normal.id, urgent.id], name: 'Morning run' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const wave = res.body as Wave;
    s.wave = wave.id;
    expect(wave.status).toBe('released');
    expect(wave.deliveries).toHaveLength(2);
    expect(wave.deliveries.every((d) => d.stage === 'picking')).toBe(true);
    expect(wave.progress.units).toBe(9);
    const codes = wave.tasks.map((t) => t.locationCode);
    expect(codes).toEqual([...codes].sort());
    expect(codes[0]).toBe('A-01');
    expect(await balance(itemId, 'on_hand')).toBe(10);
    expect(await balance(itemId, 'reserved')).toBe(9);

    const again = await h.as(picker).post(sls('/waves'), { warehouseId, deliveryIds: [wave.deliveries[0]!.id] });
    expect(again.status).toBe(409);
  });

  it('refuses to pack or ship before picking is done', async () => {
    const wave = (await h.as(picker).get(sls(`/waves/${s.wave}`))).body as Wave;
    const d = wave.deliveries[0]!;
    expect((await h.as(picker).post(sls(`/deliveries/${d.id}/ship`))).status).toBe(409);
    const pack = await h.as(picker).post(sls(`/deliveries/${d.id}/pack`), { packages: [{ lines: [{ deliveryLineId: d.lines[0]!.id, quantity: 1 }] }] });
    expect(pack.status).toBe(409);
  });

  it('confirms picks, requires a reason for a short, and trims the delivery to what was picked', async () => {
    const wave = (await h.as(picker).get(sls(`/waves/${s.wave}`))).body as Wave;
    const normal = wave.deliveries.find((d) => d.orderId === s.normal)!;
    const shortTask = wave.tasks.find((t) => t.deliveryId === normal.id && t.locationCode === 'B-02')!;
    expect(shortTask.quantity).toBe(1);

    const noReason = await h.as(picker).post(sls(`/waves/${s.wave}/picks`), { picks: [{ taskId: shortTask.id, pickedQty: 0 }] });
    expect(noReason.status).toBe(422);
    const over = await h.as(picker).post(sls(`/waves/${s.wave}/picks`), { picks: [{ taskId: shortTask.id, pickedQty: 5 }] });
    expect(over.status).toBe(422);

    const res = await h.as(picker).post(sls(`/waves/${s.wave}/picks`), {
      picks: wave.tasks.map((t) => (t.id === shortTask.id ? { taskId: t.id, pickedQty: 0, shortReason: 'Bin empty' } : { taskId: t.id, pickedQty: t.quantity })),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = res.body as Wave;
    expect(after.status).toBe('picked');
    expect(after.progress).toMatchObject({ picked: 8, short: 1 });
    const trimmed = after.deliveries.find((d) => d.orderId === s.normal)!;
    expect(trimmed.stage).toBe('picked');
    expect(trimmed.lines[0]!.quantity).toBe(6);
    expect(await balance(s.item!, 'reserved')).toBe(8);

    const twice = await h.as(picker).post(sls(`/waves/${s.wave}/picks`), { picks: [{ taskId: after.tasks[0]!.id, pickedQty: 1 }] });
    expect(twice.status).toBe(409);
  });

  it('packs every picked unit, then ships exactly from the picked bins', async () => {
    const wave = (await h.as(picker).get(sls(`/waves/${s.wave}`))).body as Wave;
    const normal = wave.deliveries.find((d) => d.orderId === s.normal)!;
    const line = normal.lines[0]!;
    const under = await h.as(picker).post(sls(`/deliveries/${normal.id}/pack`), { packages: [{ lines: [{ deliveryLineId: line.id, quantity: 5 }] }] });
    expect(under.status).toBe(422);

    const pack = await h.as(picker).post(sls(`/deliveries/${normal.id}/pack`), {
      carrier: 'DHL',
      packages: [
        { packageType: 'Carton', weightKg: 4.2, lengthCm: 40, widthCm: 30, heightCm: 20, trackingNo: 'TRK-1', lines: [{ deliveryLineId: line.id, quantity: 4 }] },
        { packageType: 'Carton', weightKg: 2.1, lines: [{ deliveryLineId: line.id, quantity: 2 }] },
      ],
    });
    expect(pack.status, JSON.stringify(pack.body)).toBe(200);
    expect(pack.body.packages).toHaveLength(2);

    const ship = await h.as(picker).post(sls(`/deliveries/${normal.id}/ship`));
    expect(ship.status, JSON.stringify(ship.body)).toBe(200);
    expect(ship.body.status).toBe('shipped');
    expect(ship.body.trackingNo).toBe('TRK-1');
    expect(ship.body.packages).toHaveLength(2);
    expect(await balance(s.item!, 'on_hand', bins['A-01'])).toBe(0);
    expect(await balance(s.item!, 'on_hand', bins['B-02'])).toBe(4);

    const ord = await h.as(rep).get(sls(`/orders/${s.normal}`));
    expect(ord.body.status).toBe('confirmed');
    expect(ord.body.lines[0].deliveredQty).toBe(6);

    const urgent = wave.deliveries.find((d) => d.orderId === s.urgent)!;
    expect((await h.as(picker).post(sls(`/deliveries/${urgent.id}/pack`), { packages: [{ lines: [{ deliveryLineId: urgent.lines[0]!.id, quantity: 2 }] }] })).status).toBe(200);
    expect((await h.as(picker).post(sls(`/deliveries/${urgent.id}/unpack`))).status).toBe(200);
    expect((await h.as(picker).post(sls(`/deliveries/${urgent.id}/pack`), { packages: [{ lines: [{ deliveryLineId: urgent.lines[0]!.id, quantity: 2 }] }] })).status).toBe(200);
    expect((await h.as(picker).post(sls(`/deliveries/${urgent.id}/ship`))).status).toBe(200);

    const done = (await h.as(picker).get(sls(`/waves/${s.wave}`))).body as Wave;
    expect(done.status).toBe('completed');
    expect(await balance(s.item!, 'on_hand')).toBe(2);
    expect(await balance(s.item!, 'reserved')).toBe(0);
    expect(await ledger(s.item!, 'on_hand')).toBe(await balance(s.item!, 'on_hand'));
    expect(await ledger(s.item!, 'reserved')).toBe(0);
  });

  it('refuses a wave it cannot fully stock and leaves nothing behind', async () => {
    const itemId = await item();
    await stock(itemId, 1, bins['A-01']!);
    const o = await order(itemId, 3);
    const before = await balance(itemId, 'reserved');
    const res = await h.as(picker).post(sls('/waves'), { warehouseId, orderIds: [o.id] });
    expect(res.status).toBe(409);
    expect(res.body.code ?? res.body.error?.code).toBe('SLS_WAVE_SHORT');
    expect(await balance(itemId, 'reserved')).toBe(before);
    const drafts = await h.db.query(`SELECT 1 FROM sls_deliveries WHERE order_id = $1`, [o.id]);
    expect(drafts.rowCount).toBe(0);
  });

  it('cancels a wave back to plain draft deliveries that can ship directly', async () => {
    const itemId = await item();
    await stock(itemId, 3, bins['A-01']!);
    const o = await order(itemId, 3);
    const wave = (await h.as(picker).post(sls('/waves'), { warehouseId, orderIds: [o.id] })).body as Wave;
    const deliveryId = wave.deliveries[0]!.id;
    expect((await h.as(picker).post(sls(`/waves/${wave.id}/cancel`), { reason: 'x' })).status).toBe(422);
    const cancelled = await h.as(picker).post(sls(`/waves/${wave.id}/cancel`), { reason: 'Truck cancelled' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    const d = await h.as(picker).get(sls(`/deliveries/${deliveryId}`));
    expect(d.body).toMatchObject({ status: 'draft', stage: 'open', waveId: null });
    expect((await h.as(picker).post(sls(`/deliveries/${deliveryId}/ship`))).status).toBe(200);
    expect(await balance(itemId, 'on_hand')).toBe(0);
  });

  it('splits a wave by zone so pickers claim a zone and only confirm their own picks', async () => {
    const op1 = await h.seedUser({ label: 'ob-op1', roles: ['warehouse-operator'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const op2 = await h.seedUser({ label: 'ob-op2', roles: ['warehouse-operator'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const zone = await h.as(h.admin).post(scm(`/warehouses/${warehouseId}/locations`), { code: `ZP${tag}`.slice(0, 12), kind: 'zone' });
    expect(zone.status, JSON.stringify(zone.body)).toBe(201);
    const zoneBin = await h.as(h.admin).post(scm(`/warehouses/${warehouseId}/locations`), { code: `ZP${tag}-1`.slice(0, 14), kind: 'bin', parentId: zone.body.id });
    expect(zoneBin.status).toBe(201);
    const zoned = await item();
    const loose = await item();
    await stock(zoned, 2, zoneBin.body.id);
    await stock(loose, 2, bins['A-01']!);
    const o = await order(zoned, 2);
    const o2 = await order(loose, 2);
    const created = await h.as(picker).post(sls('/waves'), { warehouseId, orderIds: [o.id, o2.id] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    type ZWave = Wave & { tasks: (Wave['tasks'][number] & { zoneId: string | null; assignedTo: string | null })[]; zones: { zoneId: string | null; open: number; pickers: string[] }[] };
    const wave = created.body as ZWave;
    expect(wave.zones.find((z) => z.zoneId === zone.body.id)).toMatchObject({ open: 1, pickers: [] });
    expect(wave.zones.some((z) => z.zoneId === null)).toBe(true);
    const claimPath = sls(`/waves/${wave.id}/zones`);

    const claimed = await h.as(op1).post(claimPath, { zoneId: zone.body.id });
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    const zonedTask = (claimed.body as ZWave).tasks.find((t) => t.zoneId === zone.body.id)!;
    expect(zonedTask.assignedTo).toBe(op1.id);
    expect((claimed.body as ZWave).tasks.find((t) => t.zoneId === null)!.assignedTo).toBeNull();

    const taken = await h.as(op2).post(claimPath, { zoneId: zone.body.id });
    expect(taken.status).toBe(409);
    expect(taken.body.code ?? taken.body.error?.code).toBe('SLS_ZONE_TAKEN');
    expect((await h.as(op2).post(claimPath, { zoneId: zone.body.id, userId: op1.id })).status).toBe(403);
    const stolen = await h.as(op2).post(sls(`/waves/${wave.id}/picks`), { picks: [{ taskId: zonedTask.id, pickedQty: 2 }] });
    expect(stolen.status).toBe(403);
    expect(stolen.body.code ?? stolen.body.error?.code).toBe('SLS_PICK_CLAIMED');

    expect((await h.as(op1).post(claimPath, { zoneId: zone.body.id, release: true })).status).toBe(200);
    const handed = await h.as(picker).post(claimPath, { zoneId: zone.body.id, userId: op2.id });
    expect(handed.status).toBe(200);
    expect((handed.body as ZWave).tasks.find((t) => t.id === zonedTask.id)!.assignedTo).toBe(op2.id);
    const picked = await h.as(op2).post(sls(`/waves/${wave.id}/picks`), { picks: [{ taskId: zonedTask.id, pickedQty: 2 }] });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    expect((await h.as(h.member).post(claimPath, { zoneId: null })).status).toBe(403);
  });

  it('keeps waves inside the workspace and away from users without delivery access', async () => {
    expect((await h.as(h.admin).get(sls(`/waves/${s.wave}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.member).get(sls('/waves'))).status).toBe(403);
    expect((await h.as(keeper).get(sls('/waves'))).status).toBe(200);
    const list = await h.as(picker).get(sls('/waves?status=all'));
    expect(list.status).toBe(200);
    expect(list.body.items.some((w: { id: string }) => w.id === s.wave)).toBe(true);
  });
});
