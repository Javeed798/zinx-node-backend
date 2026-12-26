import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
const s: Record<string, string> = {};

type Match = { demandType: string; lineId: string; ref: string; quantity: number; locationId: string };
type Flow = { id: string; number: string; status: string; quantity: number; allocations: { ref: string; plannedQty: number; servedQty: number; status: string }[] };

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function bin(locationId: string, bucket: 'on_hand' | 'reserved' = 'on_hand') {
  const rows = await h.admin.query<{ q: number }>(
    `SELECT coalesce(sum(${bucket}), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1 AND location_id = $2`,
    [s.item, locationId],
  );
  return rows.rows[0]?.q ?? 0;
}

async function requisition(quantity: number, requiredBy: string) {
  const req = ok(await h.api<{ id: string; number: string }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/requisitions'), {
    title: `Cross-dock need ${quantity}`, deliveryWarehouseId: s.wh, requiredBy, fulfillment: 'stock', submit: true,
    lines: [{ itemId: s.item, quantity, estimatedUnitPrice: 2 }],
  }));
  await h.approveAll(h.tenant, req.id);
  const line = await h.admin.query<{ id: string }>(`SELECT id FROM scm_requisition_lines WHERE requisition_id = $1`, [req.id]);
  return { id: req.id, number: req.number, lineId: line.rows[0]!.id };
}

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  const uom = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/uoms'), { code: 'PCX', name: 'Piece' })).id;
  s.wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'XD-MAIN', name: 'Cross-dock DC', isDefault: true })).id;
  s.bay = (await h.admin.query<{ id: string }>(`SELECT id FROM scm_locations WHERE warehouse_id = $1 AND code = 'RCV'`, [s.wh])).rows[0]!.id;
  const loc = async (body: Record<string, unknown>) => ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, `/warehouses/${s.wh}/locations`), body)).id;
  s.staging = await loc({ kind: 'staging', code: 'STG-1', name: 'Outbound lane 1' });
  s.shelf = await loc({ kind: 'bin', code: 'A-01' });
  s.item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'XD-1', name: 'Cross-dock widget', stockUomId: uom, standardCost: 2 })).id;
  s.other = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'XD-2', name: 'Nobody wants this', stockUomId: uom, standardCost: 2 })).id;

  const r1 = await requisition(4, day(0));
  const r2 = await requisition(3, day(3));
  const r3 = await requisition(2, day(40));
  Object.assign(s, { r1: r1.lineId, r2: r2.lineId, r3: r3.lineId, r1n: r1.number, r2n: r2.number, r3n: r3.number, r2id: r2.id });

  const adj = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/adjustments'), {
    warehouseId: s.wh, reasonCode: 'opening', reason: 'Inbound truck', submit: true,
    lines: [{ itemId: s.item, locationId: s.bay, qtyDelta: 10, unitCost: 2 }, { itemId: s.other, locationId: s.bay, qtyDelta: 5, unitCost: 2 }],
  }));
  await h.approveAll(h.tenant, adj.id);
}, 120_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('cross-docking', () => {
  it('is off until a staging bin is configured, and only managers configure it', async () => {
    const { admin, employee } = h.tenant;
    const settings = ok(await h.api<{ isEnabled: boolean; horizonDays: number }>(admin, 'GET', h.ws(h.tenant, `/cross-dock/settings?warehouseId=${s.wh}`)));
    expect(settings).toMatchObject({ isEnabled: false, horizonDays: 7 });
    const refused = await h.api<{ code: string }>(admin, 'POST', h.ws(h.tenant, '/cross-dock/plan'), { warehouseId: s.wh });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('XDOCK_DISABLED');

    const path = h.ws(h.tenant, `/cross-dock/settings/${s.wh}`);
    const body = { isEnabled: true, stagingLocationId: s.staging, demandTypes: ['requisition'], horizonDays: 7, autoPlan: false, takeOverPutaway: true };
    expect((await h.api(admin, 'PUT', path, { ...body, stagingLocationId: null })).status).toBe(422);
    expect((await h.api(admin, 'PUT', path, { ...body, stagingLocationId: s.bay })).status).toBe(422);
    expect((await h.api(employee, 'PUT', path, body)).status).toBe(403);
    ok(await h.api(admin, 'PUT', path, body));
  });

  it('matches bay stock to waiting requests inside the horizon, most urgent first', async () => {
    // A putaway task already queued for the bay stock does not hide it from cross-docking.
    const raised = ok(await h.api<{ created: { kind: string; quantity: number }[] }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh, kinds: ['putaway'] }));
    expect(raised.created.filter((c) => c.kind === 'putaway')).toHaveLength(2);

    const opp = ok(await h.api<{ matches: Match[]; summary: { units: number; lines: number }; canPlan: boolean }>(
      h.tenant.admin, 'GET', h.ws(h.tenant, `/cross-dock/opportunities?warehouseId=${s.wh}`),
    ));
    expect(opp.canPlan).toBe(true);
    expect(opp.matches.map((m) => [m.lineId, m.quantity])).toEqual([[s.r1, 4], [s.r2, 3]]);
    expect(opp.matches.some((m) => m.lineId === s.r3)).toBe(false);
    expect(opp.summary).toMatchObject({ units: 7, lines: 2 });
  });

  it('plans one bay-to-staging task, takes over the queued putaway, and puts away only the rest', async () => {
    const { admin } = h.tenant;
    const plan = ok(await h.api<{ created: { id: string; number: string; quantity: number; lines: unknown[] }[] }>(admin, 'POST', h.ws(h.tenant, '/cross-dock/plan'), { warehouseId: s.wh }));
    expect(plan.created).toHaveLength(1);
    expect(plan.created[0]).toMatchObject({ quantity: 7 });
    expect(plan.created[0]!.lines).toHaveLength(2);
    s.task = plan.created[0]!.id;
    // Planning reserves nothing and moves nothing.
    expect(await bin(s.bay)).toBe(10);
    expect(await bin(s.staging)).toBe(0);

    const putaways = await h.admin.query<{ status: string; quantity: number }>(
      `SELECT status, quantity::float AS quantity FROM scm_warehouse_tasks WHERE kind = 'putaway' AND item_id = $1 ORDER BY created_at`, [s.item]);
    expect(putaways.rows.map((r) => r.status)).toEqual(['cancelled']);
    const rest = ok(await h.api<{ created: { kind: string; quantity: number; sku: string }[] }>(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh, kinds: ['putaway'] }));
    expect(rest.created.filter((c) => c.sku === 'XD-1')).toEqual([expect.objectContaining({ kind: 'putaway', quantity: 3 })]);

    const again = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, '/cross-dock/plan'), { warehouseId: s.wh }));
    expect(again.created).toHaveLength(0);
  });

  it('reserves what reached staging for each request in plan order when the move completes', async () => {
    const { admin } = h.tenant;
    const task = ok(await h.api<{ kind: string; toLocationId: string }>(admin, 'GET', h.ws(h.tenant, `/warehouse-tasks/${s.task}`)));
    expect(task).toMatchObject({ kind: 'cross_dock', toLocationId: s.staging });
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.task}/claim`)));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.task}/complete`), { quantity: 5, shortReason: 'Two cartons crushed' }));

    expect(await bin(s.bay)).toBe(5);
    expect(await bin(s.staging)).toBe(5);
    expect(await bin(s.staging, 'reserved')).toBe(5);
    const lines = await h.admin.query<{ id: string; reserved: number }>(
      `SELECT id, reserved_qty::float AS reserved FROM scm_requisition_lines WHERE id = ANY($1::uuid[])`, [[s.r1, s.r2]]);
    expect(Object.fromEntries(lines.rows.map((r) => [r.id, r.reserved]))).toEqual({ [s.r1]: 4, [s.r2]: 1 });
    const picks = await h.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM scm_stock_issues WHERE source_type = 'requisition' AND source_ref = ANY($1::text[])`, [[s.r1n, s.r2n]]);
    expect(picks.rows[0]!.n).toBe(2);

    const flows = ok(await h.api<{ items: Flow[] }>(admin, 'GET', h.ws(h.tenant, `/cross-dock/flows?warehouseId=${s.wh}&status=done`)));
    expect(flows.items[0]!.allocations.map((a) => [a.ref, a.servedQty, a.status])).toEqual([[s.r1n, 4, 'served'], [s.r2n, 1, 'partial']]);
  });

  it('frees the demand again when a cross-dock is cancelled', async () => {
    const { admin } = h.tenant;
    // The remaining request need (2) can only use bay stock that is not already promised to the putaway task.
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${(await h.admin.query<{ id: string }>(
      `SELECT id FROM scm_warehouse_tasks WHERE kind = 'putaway' AND item_id = $1 AND status = 'open'`, [s.item])).rows[0]!.id}/cancel`), { reason: 'Hold for the lane' }));
    const plan = ok(await h.api<{ created: { id: string; quantity: number }[] }>(admin, 'POST', h.ws(h.tenant, '/cross-dock/plan'), {
      warehouseId: s.wh, lines: [{ demandType: 'requisition', lineId: s.r2 }],
    }));
    expect(plan.created[0]).toMatchObject({ quantity: 2 });
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${plan.created[0]!.id}/cancel`), { reason: 'Customer will collect' }));
    const flows = ok(await h.api<{ items: Flow[] }>(admin, 'GET', h.ws(h.tenant, `/cross-dock/flows?warehouseId=${s.wh}&status=cancelled`)));
    expect(flows.items[0]!.allocations[0]).toMatchObject({ status: 'cancelled', servedQty: 0 });
    const opp = ok(await h.api<{ matches: Match[] }>(admin, 'GET', h.ws(h.tenant, `/cross-dock/opportunities?warehouseId=${s.wh}`)));
    expect(opp.matches.find((m) => m.lineId === s.r2)?.quantity).toBe(2);
  });

  it('plans automatically with the task queue when auto-planning is on', async () => {
    const { admin } = h.tenant;
    ok(await h.api(admin, 'PUT', h.ws(h.tenant, `/cross-dock/settings/${s.wh}`), {
      isEnabled: true, stagingLocationId: s.staging, demandTypes: ['requisition'], horizonDays: 60, autoPlan: true, takeOverPutaway: true,
    }));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh, kinds: ['putaway'] }));
    const live = ok(await h.api<{ items: Flow[] }>(admin, 'GET', h.ws(h.tenant, `/cross-dock/flows?warehouseId=${s.wh}`)));
    expect(live.items).toHaveLength(1);
    expect(live.items[0]!.allocations.map((a) => [a.ref, a.plannedQty])).toEqual([[s.r2n, 2], [s.r3n, 2]]);
    // What is left in the bay after the cross-dock goes to putaway.
    const tasks = await h.admin.query<{ kind: string; quantity: number }>(
      `SELECT kind, quantity::float AS quantity FROM scm_warehouse_tasks WHERE item_id = $1 AND status = 'open' ORDER BY kind`, [s.item]);
    expect(tasks.rows).toEqual([{ kind: 'cross_dock', quantity: 4 }, { kind: 'putaway', quantity: 1 }]);
  });

  it('keeps cross-docking inside its tenant and away from people without access', async () => {
    expect((await h.api(h.tenant.employee, 'GET', h.ws(h.tenant, `/cross-dock/opportunities?warehouseId=${s.wh}`))).status).toBe(403);
    expect((await h.api(h.other.admin, 'GET', h.ws(h.other, `/cross-dock/opportunities?warehouseId=${s.wh}`))).status).toBe(422);
    expect((await h.api(h.other.admin, 'PUT', h.ws(h.other, `/cross-dock/settings/${s.wh}`), {
      isEnabled: false, stagingLocationId: null, demandTypes: ['requisition'], horizonDays: 7, autoPlan: false, takeOverPutaway: true,
    })).status).toBe(422);
    const theirs = ok(await h.api<{ items: unknown[] }>(h.other.admin, 'GET', h.ws(h.other, '/cross-dock/flows?status=all')));
    expect(theirs.items).toEqual([]);
  });
});
