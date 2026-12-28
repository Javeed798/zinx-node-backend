import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let rep: TestUser;
let buyer: TestUser;
let keeper: TestUser;
let companyId: string;
let warehouseId: string;
let uomId: string;
let vendorId: string;

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;
const scm = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;
const approvals = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/approvals${rest}`;

const tag = `${Date.now() % 1_000_000}`;
let counter = 0;

async function item(extra: Record<string, unknown> = {}) {
  const sku = `E2E-OM-${tag}-${++counter}`;
  const res = await h.as(h.admin).post(scm('/items'), { sku, name: `E2E OM item ${counter}`, stockUomId: uomId, standardCost: 4, ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function stock(itemId: string, quantity: number) {
  const res = await h.as(keeper).post(scm('/adjustments'), {
    warehouseId, reasonCode: 'opening', reason: 'E2E opening', submit: true, lines: [{ itemId, qtyDelta: quantity, unitCost: 4 }],
  });
  expect(res.status).toBe(201);
  await approveFor(res.body.id);
}

async function approveFor(entityId: string) {
  const request = (await h.db.query<{ id: string; status: string }>(
    `SELECT id, status FROM core_approval_requests WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [entityId])).rows[0];
  if (request?.status === 'pending') {
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'approve' })).status).toBe(200);
  }
}

async function order(lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, user: TestUser = rep) {
  const res = await h.as(user).post(sls('/orders'), { companyId, warehouseId, lines, confirm: true, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; number: string; status: string; priority: number; lines: { id: string; fulfillment: string; reservedQty: number; deliveredQty: number }[] };
}

const reservedFor = async (itemId: string) =>
  Number((await h.db.query<{ q: string }>(`SELECT coalesce(sum(reserved), 0)::text AS q FROM scm_stock_balances WHERE item_id = $1`, [itemId])).rows[0]!.q);
const onHand = async (itemId: string) =>
  Number((await h.db.query<{ q: string }>(`SELECT coalesce(sum(on_hand), 0)::text AS q FROM scm_stock_balances WHERE item_id = $1`, [itemId])).rows[0]!.q);

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [ws]);
  }
  rep = await h.seedUser({ label: 'om-rep', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  buyer = await h.seedUser({ label: 'om-buyer', roles: ['sales-manager', 'procurement-officer'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  keeper = await h.seedUser({ label: 'om-keeper', roles: ['inventory-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: `E2E OM Customer ${tag}` });
  expect(company.status).toBe(201);
  companyId = company.body.id;
  const uom = await h.as(h.admin).post(scm('/uoms'), { code: `OM${tag}`.slice(0, 10), name: 'E2E OM each' });
  expect(uom.status).toBe(201);
  uomId = uom.body.id;
  const wh = await h.as(h.admin).post(scm('/warehouses'), { code: `OM-${tag}`, name: 'E2E OM Warehouse' });
  expect(wh.status).toBe(201);
  warehouseId = wh.body.id;
  const vendor = await h.as(h.admin).post(scm('/vendors'), { name: `E2E Drop Vendor ${tag}`, email: `drop-${tag}@example.com` });
  expect(vendor.status).toBe(201);
  vendorId = vendor.body.id;
  await h.db.query(`UPDATE scm_vendors SET status = 'active' WHERE id = $1`, [vendorId]);
});

afterAll(async () => {
  await h?.close();
});

describe('backorders', () => {
  it('ranks short lines by priority, then allocates free stock in that order', async () => {
    const itemId = await item();
    const normal = await order([{ itemId, quantity: 5, unitPrice: 10 }], { requestedDate: '2030-01-10' });
    const urgent = await order([{ itemId, quantity: 4, unitPrice: 10 }], { requestedDate: '2030-02-01', priority: 2 });
    expect(urgent.priority).toBe(2);

    let list = await h.as(rep).get(sls(`/backorders?itemId=${itemId}`));
    expect(list.status).toBe(200);
    expect(list.body.rows.map((r: { orderId: string }) => r.orderId)).toEqual([urgent.id, normal.id]);
    expect(list.body.rows.every((r: { status: string }) => r.status === 'no_supply')).toBe(true);
    expect(list.body.summary.unitsShort).toBe(9);

    await stock(itemId, 6);
    list = await h.as(rep).get(sls(`/backorders?itemId=${itemId}`));
    const [first, second] = list.body.rows;
    expect(first.status).toBe('allocatable');
    expect(first.allocatableNow).toBe(4);
    expect(second.status).toBe('partial');
    expect(second.allocatableNow).toBe(2);

    const run = await h.as(rep).post(sls('/backorders/allocate'), { itemId });
    expect(run.status).toBe(200);
    expect(run.body.reserved).toBe(6);
    expect(await reservedFor(itemId)).toBe(6);
    expect(await onHand(itemId)).toBe(6);

    list = await h.as(rep).get(sls(`/backorders?itemId=${itemId}`));
    expect(list.body.rows).toHaveLength(1);
    expect(list.body.rows[0].orderId).toBe(normal.id);
    expect(list.body.rows[0].short).toBe(3);

    const again = await h.as(rep).post(sls('/backorders/allocate'), { itemId });
    expect(again.body.reserved).toBe(0);
    expect(await reservedFor(itemId)).toBe(6);
  });

  it('lists approved vendors for drop shipping', async () => {
    const res = await h.as(rep).get(sls(`/lookups/vendors?q=${encodeURIComponent(`Drop Vendor ${tag}`)}`));
    expect(res.status).toBe(200);
    expect(res.body.map((v: { id: string }) => v.id)).toContain(vendorId);
    expect((await h.as(h.member).get(sls('/lookups/vendors'))).status).toBe(403);
  });

  it('keeps employees out and validates input', async () => {
    expect((await h.as(h.member).get(sls('/backorders'))).status).toBe(403);
    expect((await h.as(h.member).post(sls('/backorders/allocate'), {})).status).toBe(403);
    expect((await h.as(rep).get(sls('/backorders?itemId=nope'))).status).toBe(422);
    expect((await h.as(rep).patch(sls(`/orders/${(await order([{ description: 'E2E', quantity: 1, unitPrice: 1 }])).id}`), { priority: 9 })).status).toBe(422);
  });
});

describe('drop shipping', () => {
  it('buys from the vendor, ships to the customer and never touches warehouse stock', async () => {
    const itemId = await item();
    const o = await order([{ itemId, quantity: 3, unitPrice: 40, fulfillment: 'drop_ship', dropShipVendorId: vendorId }]);
    expect(o.status).toBe('confirmed');
    const lineId = o.lines[0]!.id;
    expect(o.lines[0]!.fulfillment).toBe('drop_ship');
    expect(o.lines[0]!.deliveredQty).toBe(0);
    expect(o.lines[0]!.reservedQty).toBe(0);
    expect((await h.as(rep).get(sls(`/backorders?itemId=${itemId}`))).body.rows).toHaveLength(0);

    const denied = await h.as(rep).post(sls(`/orders/${o.id}/drop-ship`), {});
    expect(denied.status).toBe(403);

    const raised = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship`), { unitPrices: { [lineId]: 25 } });
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    expect(raised.body.purchaseOrders).toHaveLength(1);
    const poId = raised.body.purchaseOrders[0].id as string;
    const po = (await h.db.query<{ drop: string; address: string; status: string }>(
      `SELECT drop_ship_order_id AS drop, delivery_address AS address, status FROM scm_purchase_orders WHERE id = $1`, [poId])).rows[0]!;
    expect(po.drop).toBe(o.id);
    expect(po.address).toContain('DROP SHIP');
    expect((await h.db.query(`SELECT 1 FROM scm_po_lines WHERE po_id = $1 AND sales_order_line_id = $2`, [poId, lineId])).rows).toHaveLength(1);
    expect((await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship`), {})).body.code).toBe('SLS_NOTHING_TO_ORDER');

    const early = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship/shipments`), { poId });
    if (po.status === 'pending_approval') expect(early.status).toBe(409);
    await approveFor(poId);

    const poLineId = (await h.db.query<{ id: string }>(`SELECT id FROM scm_po_lines WHERE po_id = $1`, [poId])).rows[0]!.id;
    const grn = await h.as(h.admin).post(scm('/receipts'), { poId, lines: [{ poLineId, receivedQty: 1 }] });
    expect(grn.status).toBe(409);
    expect(grn.body.code).toBe('PO_DROP_SHIP');

    const over = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship/shipments`), { poId, lines: [{ orderLineId: lineId, quantity: 5 }] });
    expect(over.status).toBe(422);

    const part = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship/shipments`), { poId, lines: [{ orderLineId: lineId, quantity: 2 }], trackingNo: 'E2E-TRK' });
    expect(part.status, JSON.stringify(part.body)).toBe(201);
    const line = part.body.order.lines[0];
    expect(line.deliveredQty).toBe(2);
    expect(line.cogsValue).toBe(50);
    expect(part.body.order.deliveries[0].dropShip).toBe(true);
    expect((await h.db.query<{ status: string }>(`SELECT status FROM scm_purchase_orders WHERE id = $1`, [poId])).rows[0]!.status).toBe('partially_received');

    const rest = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship/shipments`), { poId });
    expect(rest.status).toBe(201);
    expect(rest.body.order.lines[0].deliveredQty).toBe(3);
    expect((await h.db.query<{ status: string }>(`SELECT status FROM scm_purchase_orders WHERE id = $1`, [poId])).rows[0]!.status).toBe('received');
    expect((await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship/shipments`), { poId })).status).toBe(409);

    expect(await onHand(itemId)).toBe(0);
    expect((await h.db.query(`SELECT 1 FROM scm_stock_ledger WHERE item_id = $1`, [itemId])).rows).toHaveLength(0);

    const invoice = await h.as(rep).post(sls('/invoices'), { orderId: o.id });
    expect(invoice.status).toBe(201);
    expect(Number(invoice.body.amount)).toBe(120);
    expect((await h.as(rep).get(sls(`/orders/${o.id}`))).body.status).toBe('completed');
  });

  it('blocks cancelling an order while its drop-ship purchase order is open', async () => {
    const itemId = await item();
    const o = await order([{ itemId, quantity: 1, unitPrice: 10, fulfillment: 'drop_ship', dropShipVendorId: vendorId }]);
    const raised = await h.as(buyer).post(sls(`/orders/${o.id}/drop-ship`), { submit: false });
    expect(raised.status).toBe(201);
    const cancel = await h.as(rep).post(sls(`/orders/${o.id}/cancel`));
    expect(cancel.status).toBe(409);
    expect(cancel.body.code).toBe('SLS_DROP_SHIP_OPEN');
  });

  it('switches a confirmed line between stock and drop ship, moving its reservation', async () => {
    const itemId = await item();
    await stock(itemId, 2);
    const o = await order([{ itemId, quantity: 2, unitPrice: 10 }]);
    const lineId = o.lines[0]!.id;
    expect(await reservedFor(itemId)).toBe(2);

    const toDrop = await h.as(rep).put(sls(`/orders/${o.id}/lines/${lineId}/fulfillment`), { fulfillment: 'drop_ship', vendorId });
    expect(toDrop.status, JSON.stringify(toDrop.body)).toBe(200);
    expect(toDrop.body.lines[0].fulfillment).toBe('drop_ship');
    expect(await reservedFor(itemId)).toBe(0);

    const back = await h.as(rep).put(sls(`/orders/${o.id}/lines/${lineId}/fulfillment`), { fulfillment: 'stock' });
    expect(back.status).toBe(200);
    expect(back.body.lines[0].reservedQty).toBe(2);
    expect(await reservedFor(itemId)).toBe(2);
  });

  it('validates drop-ship lines', async () => {
    const bad = await h.as(rep).post(sls('/orders'), { companyId, warehouseId, lines: [{ description: 'E2E', quantity: 1, unitPrice: 1, fulfillment: 'drop_ship' }] });
    expect(bad.status).toBe(422);
    const noVendor = await h.as(rep).post(sls('/orders'), { companyId, warehouseId, lines: [{ itemId: await item(), quantity: 1, unitPrice: 1, fulfillment: 'drop_ship' }] });
    expect(noVendor.status).toBe(422);
    const preferred = await item({ preferredVendorId: vendorId });
    const ok = await order([{ itemId: preferred, quantity: 1, unitPrice: 10, fulfillment: 'drop_ship' }]);
    expect(ok.lines[0]!.fulfillment).toBe('drop_ship');
  });

  it('keeps drop-ship actions inside the workspace', async () => {
    const itemId = await item();
    const o = await order([{ itemId, quantity: 1, unitPrice: 10, fulfillment: 'drop_ship', dropShipVendorId: vendorId }]);
    expect((await h.as(h.admin).post(sls(`/orders/${o.id}/drop-ship`, h.otherWorkspaceId), {})).status).toBe(404);
    expect((await h.as(h.admin).put(sls(`/orders/${o.id}/lines/${o.lines[0]!.id}/fulfillment`, h.otherWorkspaceId), { fulfillment: 'stock' })).status).toBe(404);
  });
});
