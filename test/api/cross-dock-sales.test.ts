import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let rep: TestUser;
let operator: TestUser;
let warehouseId: string;
let bayId: string;
let stagingId: string;
let itemId: string;
let orderId: string;

const sls = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/sales${rest}`;
const scm = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;
const tag = `${Date.now() % 1_000_000}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  rep = await h.seedUser({ label: 'xd-rep', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  operator = await h.seedUser({ label: 'xd-op', roles: ['warehouse-operator'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: `E2E XD Customer ${tag}` });
  const uom = await h.as(h.admin).post(scm('/uoms'), { code: `XD${tag}`.slice(0, 10), name: 'E2E XD each' });
  const wh = await h.as(h.admin).post(scm('/warehouses'), { code: `XD-${tag}`, name: 'E2E XD Warehouse' });
  expect(wh.status).toBe(201);
  warehouseId = wh.body.id;
  bayId = (await h.db.query<{ id: string }>(`SELECT id FROM scm_locations WHERE warehouse_id = $1 AND code = 'RCV'`, [warehouseId])).rows[0]!.id;
  const staging = await h.as(h.admin).post(scm(`/warehouses/${warehouseId}/locations`), { code: 'LANE-1', kind: 'staging' });
  expect(staging.status, JSON.stringify(staging.body)).toBe(201);
  stagingId = staging.body.id;
  const item = await h.as(h.admin).post(scm('/items'), { sku: `E2E-XD-${tag}`, name: 'E2E XD item', stockUomId: uom.body.id, standardCost: 4 });
  itemId = item.body.id;

  const order = await h.as(rep).post(sls('/orders'), { companyId: company.body.id, warehouseId, lines: [{ itemId, quantity: 3, unitPrice: 10 }], confirm: true });
  expect(order.status, JSON.stringify(order.body)).toBe(201);
  orderId = order.body.id;

  const adj = await h.as(h.admin).post(scm('/adjustments'), {
    warehouseId, reasonCode: 'opening', reason: 'Inbound truck', submit: true, lines: [{ itemId, qtyDelta: 5, unitCost: 4, locationId: bayId }],
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  const request = (await h.db.query<{ id: string; status: string }>(
    `SELECT id, status FROM core_approval_requests WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [adj.body.id])).rows[0];
  if (request?.status === 'pending') {
    await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/approvals/requests/${request.id}/decide`, { decision: 'approve' });
  }
});

afterAll(async () => {
  await h?.close();
});

describe('cross-docking sales backorders', () => {
  it('sends received stock to the outbound lane for a confirmed order and the wave picks it there', async () => {
    const put = await h.as(h.admin).put(scm(`/cross-dock/settings/${warehouseId}`), {
      isEnabled: true, stagingLocationId: stagingId, demandTypes: ['sales_order'], horizonDays: 14, autoPlan: false, takeOverPutaway: true,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const opp = await h.as(operator).get(scm(`/cross-dock/opportunities?warehouseId=${warehouseId}`));
    expect(opp.status).toBe(200);
    expect(opp.body.matches).toEqual([expect.objectContaining({ demandType: 'sales_order', demandId: orderId, quantity: 3 })]);
    expect((await h.as(operator).post(scm('/cross-dock/plan'), { warehouseId })).status).toBe(403);

    const plan = await h.as(h.admin).post(scm('/cross-dock/plan'), { warehouseId });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const taskId = plan.body.created[0].id as string;

    expect((await h.as(operator).post(scm(`/warehouse-tasks/${taskId}/claim`))).status).toBe(200);
    const done = await h.as(operator).post(scm(`/warehouse-tasks/${taskId}/complete`), { quantity: 3 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    const held = await h.db.query<{ locationId: string; q: number }>(
      `SELECT r.location_id AS "locationId", sum(r.quantity)::float AS q FROM scm_reservations r JOIN sls_order_lines l ON l.id = r.source_id
        WHERE r.source_type = 'sales_order' AND l.order_id = $1 AND r.status = 'active' GROUP BY location_id`,
      [orderId],
    );
    expect(held.rows).toEqual([{ locationId: stagingId, q: 3 }]);

    const wave = await h.as(rep).post(sls('/waves'), { warehouseId, orderIds: [orderId] });
    expect(wave.status, JSON.stringify(wave.body)).toBe(201);
    expect(wave.body.tasks.map((t: { locationCode: string }) => t.locationCode)).toEqual(['LANE-1']);
  });

  it('does not cross-dock what the order no longer needs', async () => {
    const opp = await h.as(h.admin).get(scm(`/cross-dock/opportunities?warehouseId=${warehouseId}`));
    expect(opp.body.matches).toEqual([]);
    expect(opp.body.positions[0]).toMatchObject({ available: 2 });
  });
});
