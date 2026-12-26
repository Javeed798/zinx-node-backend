import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let keeper: TestUser;
let uomId: string;
let warehouseId: string;

const scm = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/supply${rest}`;
const approvals = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/approvals${rest}`;

let skuCounter = 0;
async function item() {
  const sku = `E2E-SKU-${Date.now() % 1_000_000}-${++skuCounter}`;
  const res = await h.as(h.admin).post(scm('/items'), { sku, name: `E2E item ${skuCounter}`, stockUomId: uomId, standardCost: 2 });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function adjustment(itemId: string, qtyDelta: number, user: TestUser = keeper) {
  const res = await h.as(user).post(scm('/adjustments'), {
    warehouseId,
    reasonCode: qtyDelta > 0 ? 'opening' : 'loss',
    reason: 'E2E adjustment',
    submit: true,
    lines: [{ itemId, qtyDelta, unitCost: 2 }],
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const adjustmentStatus = async (id: string) =>
  (await h.db.query<{ status: string }>(`SELECT status FROM scm_stock_adjustments WHERE id = $1`, [id])).rows[0]?.status;

const requestFor = async (entityId: string) =>
  (await h.db.query<{ id: string; status: string }>(`SELECT id, status FROM core_approval_requests WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [entityId]))
    .rows[0];

const onHand = async (itemId: string) =>
  Number(
    (await h.db.query<{ qty: string }>(`SELECT coalesce(sum(on_hand), 0)::text AS qty FROM scm_stock_balances WHERE item_id = $1`, [itemId])).rows[0]!.qty,
  );

beforeAll(async () => {
  h = await createHarness();
  keeper = await h.seedUser({ label: 'scm-keeper', roles: ['inventory-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const uom = await h.as(h.admin).post(scm('/uoms'), { code: 'E2EEA', name: 'E2E each' });
  expect(uom.status).toBe(201);
  uomId = uom.body.id;
  const wh = await h.as(h.admin).post(scm('/warehouses'), { code: 'E2E-INV', name: 'E2E Inventory' });
  expect(wh.status).toBe(201);
  warehouseId = wh.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps supply away from employees', async () => {
    expect((await h.anon.get(scm('/items'))).status).toBe(401);
    expect((await h.as(h.member).get(scm('/items'))).status).toBe(403);
    expect((await h.as(h.member).post(scm('/adjustments'), {})).status).toBe(403);
  });

  it('serves the dashboard, catalog and stock views', async () => {
    for (const path of ['/dashboard', '/items', '/uoms', '/warehouses', '/stock', '/adjustments', '/transfers']) {
      expect((await h.as(keeper).get(scm(path))).status, path).toBe(200);
    }
  });

  it('validates items', async () => {
    expect((await h.as(h.admin).post(scm('/items'), { sku: 'E2E-NOUOM', name: 'x' })).status).toBe(422);
  });
});

describe('stock adjustments', () => {
  it('posts stock only after someone other than the requester approves', async () => {
    const itemId = await item();
    const adj = await adjustment(itemId, 10);
    expect(await adjustmentStatus(adj)).toBe('pending_approval');
    expect(await onHand(itemId)).toBe(0);

    const request = (await requestFor(adj))!;
    const self = await h.as(keeper).post(approvals(`/requests/${request.id}/decide`), { decision: 'approve' });
    expect(self.status).toBe(403);
    expect(await onHand(itemId)).toBe(0);

    const inbox = await h.as(h.admin).get(approvals('/inbox'));
    expect(JSON.stringify(inbox.body)).toContain(request.id);
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'approve' })).status).toBe(200);
    expect(await adjustmentStatus(adj)).toBe('posted');
    expect(await onHand(itemId)).toBe(10);
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'approve' })).status).toBe(409);
  });

  it('needs a reason to reject, and leaves stock untouched', async () => {
    const itemId = await item();
    const adj = await adjustment(itemId, 5);
    const request = (await requestFor(adj))!;
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'reject' })).status).toBe(422);
    expect((await h.as(h.admin).post(approvals(`/requests/${request.id}/decide`), { decision: 'reject', comment: 'E2E no' })).status).toBe(200);
    expect(await adjustmentStatus(adj)).toBe('rejected');
    expect(await onHand(itemId)).toBe(0);
  });

  it('never drives stock negative', async () => {
    const itemId = await item();
    const seed = await adjustment(itemId, 3);
    await h.as(h.admin).post(approvals(`/requests/${(await requestFor(seed))!.id}/decide`), { decision: 'approve' });
    expect(await onHand(itemId)).toBe(3);

    const drain = await adjustment(itemId, -50);
    const decided = await h.as(h.admin).post(approvals(`/requests/${(await requestFor(drain))!.id}/decide`), { decision: 'approve' });
    expect(decided.status).toBeGreaterThanOrEqual(400);
    expect(await onHand(itemId)).toBe(3);
  });

  it('cancels a pending adjustment', async () => {
    const adj = await adjustment(await item(), 1);
    expect((await h.as(keeper).post(scm(`/adjustments/${adj}/cancel`))).status).toBe(200);
    expect(await adjustmentStatus(adj)).toBe('cancelled');
  });
});

describe('workspace isolation', () => {
  it('keeps items and adjustments inside their workspace', async () => {
    const itemId = await item();
    const adj = await adjustment(itemId, 1);
    expect((await h.as(h.admin).get(scm(`/items/${itemId}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).get(scm(`/adjustments/${adj}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).post(scm(`/adjustments/${adj}/cancel`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('refuses another workspace\'s item on an adjustment', async () => {
    const theirUom = await h.as(h.admin).post(scm('/uoms', h.otherWorkspaceId), { code: 'E2EEB', name: 'E2E each' });
    const theirs = await h.as(h.admin).post(scm('/items', h.otherWorkspaceId), { sku: 'E2E-THEIRS', name: 'E2E theirs', stockUomId: theirUom.body.id });
    expect(theirs.status).toBe(201);
    const res = await h.as(keeper).post(scm('/adjustments'), {
      warehouseId,
      reasonCode: 'opening',
      reason: 'E2E foreign item',
      lines: [{ itemId: theirs.body.id, qtyDelta: 1 }],
    });
    expect([404, 422]).toContain(res.status);
  });
});
