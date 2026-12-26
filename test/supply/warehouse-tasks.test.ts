import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
const s: Record<string, string> = {};
let restore: () => void = () => undefined;

type Task = { id: string; number: string; kind: string; status: string; priority: number; zoneId: string | null; fromLocationId: string | null; toLocationId: string | null; quantity: number; doneQty: number; assignedTo: string | null; shortReason: string | null };

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function bin(itemId: string, locationId: string) {
  const rows = await h.admin.query<{ q: number }>(
    `SELECT coalesce(sum(on_hand), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1 AND location_id = $2`,
    [itemId, locationId],
  );
  return rows.rows[0]?.q ?? 0;
}

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  const uom = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/uoms'), { code: 'PCW', name: 'Piece' })).id;
  s.wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'WT-MAIN', name: 'Task DC', isDefault: true })).id;
  const loc = async (body: Record<string, unknown>) => ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, `/warehouses/${s.wh}/locations`), body)).id;
  s.bay = (await h.admin.query<{ id: string }>(`SELECT id FROM scm_locations WHERE warehouse_id = $1 AND code = 'RCV'`, [s.wh])).rows[0]!.id;
  s.za = await loc({ kind: 'zone', code: 'ZA', name: 'Fast pick' });
  s.za1 = await loc({ kind: 'bin', code: 'ZA-01', parentId: s.za });
  s.za2 = await loc({ kind: 'bin', code: 'ZA-02', parentId: s.za });
  s.zb = await loc({ kind: 'zone', code: 'ZB', name: 'Reserve' });
  s.zb1 = await loc({ kind: 'bin', code: 'ZB-01', parentId: s.zb });
  s.zb2 = await loc({ kind: 'bin', code: 'ZB-02', parentId: s.zb });
  const item = async (sku: string) => ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku, name: sku, stockUomId: uom, standardCost: 1 })).id;
  s.a = await item('WT-A');
  s.b = await item('WT-B');
  const adj = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/adjustments'), {
    warehouseId: s.wh, reasonCode: 'opening', reason: 'Opening stock', submit: true,
    lines: [{ itemId: s.a, locationId: s.bay, qtyDelta: 10, unitCost: 1 }, { itemId: s.b, locationId: s.zb1, qtyDelta: 50, unitCost: 1 }],
  }));
  await h.approveAll(h.tenant, adj.id);
  ok(await h.api(admin, 'POST', h.ws(h.tenant, '/putaway-rules'), { warehouseId: s.wh, name: 'A to fast pick', itemId: s.a, targetLocationId: s.za1, strategy: 'fixed' }));
  // The employee is a zone operator for ZA with task WRITE only.
  restore = h.grant(h.tenant.employee, { 'people.my-resources': 300, 'supply.warehouse-tasks': 300 });
}, 120_000);

afterAll(async () => {
  restore();
  await h?.close();
}, 60_000);

describe('warehouse task queue', () => {
  it('validates pick-face rules', async () => {
    const { admin } = h.tenant;
    const path = h.ws(h.tenant, '/bin-replenishment-rules');
    expect((await h.api(admin, 'POST', path, { warehouseId: s.wh, itemId: s.b, locationId: s.za2, minQty: 10, maxQty: 10 })).status).toBe(422);
    expect((await h.api(admin, 'POST', path, { warehouseId: s.wh, itemId: s.b, locationId: s.za, minQty: 5, maxQty: 20 })).status).toBe(422);
    ok(await h.api(admin, 'POST', path, { warehouseId: s.wh, itemId: s.b, locationId: s.za2, minQty: 5, maxQty: 20 }));
    expect((await h.api(admin, 'POST', path, { warehouseId: s.wh, itemId: s.b, locationId: s.za2, minQty: 1, maxQty: 2 })).status).toBe(409);
    expect((await h.api(h.tenant.employee, 'POST', path, { warehouseId: s.wh, itemId: s.a, locationId: s.za2, minQty: 1, maxQty: 2 })).status).toBe(403);
  });

  it('generates putaway and replenishment tasks routed to zones, once', async () => {
    const { admin } = h.tenant;
    const run = ok(await h.api<{ created: { id: string; kind: string; quantity: number }[] }>(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh }));
    expect(run.created.map((c) => c.kind).sort()).toEqual(['putaway', 'replenish']);
    const list = ok(await h.api<{ items: Task[]; total: number }>(admin, 'GET', h.ws(h.tenant, `/warehouse-tasks?warehouseId=${s.wh}`)));
    const putaway = list.items.find((t) => t.kind === 'putaway')!;
    const repl = list.items.find((t) => t.kind === 'replenish')!;
    expect(putaway).toMatchObject({ fromLocationId: s.bay, toLocationId: s.za1, zoneId: s.za, quantity: 10, status: 'open' });
    expect(repl).toMatchObject({ fromLocationId: s.zb1, toLocationId: s.za2, zoneId: s.zb, quantity: 20, priority: 1 });
    Object.assign(s, { putaway: putaway.id, repl: repl.id });

    const again = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh }));
    expect(again.created).toHaveLength(0);
    // Planning a task never moves stock.
    expect(await bin(s.a, s.bay)).toBe(10);
  });

  it('hands zone operators only work in their zones', async () => {
    const { admin, employee } = h.tenant;
    const people = ok(await h.api<{ items: { userId: string }[] }>(admin, 'GET', h.ws(h.tenant, '/warehouse-tasks/operators')));
    expect(people.items.map((p) => p.userId)).toContain(employee.userId);
    expect(people.items.map((p) => p.userId)).not.toContain(h.other.employee.userId);
    expect((await h.api(admin, 'PUT', h.ws(h.tenant, `/warehouse-zones/${s.za}/operators`), { userIds: [h.other.employee.userId] })).status).toBe(422);
    ok(await h.api(admin, 'PUT', h.ws(h.tenant, `/warehouse-zones/${s.za}/operators`), { userIds: [employee.userId] }));
    const zones = ok(await h.api<{ items: { id: string; bins: number; operators: { userId: string }[] }[] }>(admin, 'GET', h.ws(h.tenant, `/warehouse-zones?warehouseId=${s.wh}`)));
    expect(zones.items.find((z) => z.id === s.za)).toMatchObject({ bins: 2, operators: [{ userId: employee.userId }] });

    const next = ok(await h.api<{ task: Task; claimed: boolean }>(employee, 'POST', h.ws(h.tenant, '/warehouse-tasks/next'), { warehouseId: s.wh }));
    expect(next).toMatchObject({ claimed: true, task: { id: s.putaway, status: 'assigned', assignedTo: employee.userId } });
    const again = ok(await h.api<{ task: Task; claimed: boolean }>(employee, 'POST', h.ws(h.tenant, '/warehouse-tasks/next'), { warehouseId: s.wh }));
    expect(again).toMatchObject({ claimed: false, task: { id: s.putaway } });

    const outside = await h.api<{ code: string }>(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.repl}/claim`));
    expect(outside.status).toBe(403);
    expect(outside.body.code).toBe('TASK_OUTSIDE_ZONE');
    expect((await h.api(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.repl}/cancel`), { reason: 'not mine' })).status).toBe(403);
  });

  it('posts the move through the ledger when the operator completes', async () => {
    const { admin, employee } = h.tenant;
    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}/claim`))).status).toBe(409);
    ok(await h.api(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}/start`)));
    expect((await h.api(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}/complete`), { quantity: 11 })).status).toBe(422);
    const done = ok(await h.api<Task>(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}/complete`), { quantity: 10 }));
    expect(done).toMatchObject({ status: 'done', doneQty: 10 });
    expect(await bin(s.a, s.bay)).toBe(0);
    expect(await bin(s.a, s.za1)).toBe(10);
    const ledger = await h.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_stock_ledger WHERE source_type = 'warehouse_task' AND source_id = $1`, [s.putaway]);
    expect(ledger.rows[0]!.n).toBe(2);
    expect((await h.api(employee, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}/complete`), { quantity: 10 })).status).toBe(409);
  });

  it('closes a short replenishment with a reason and re-triggers only below the minimum', async () => {
    const { admin } = h.tenant;
    expect((await h.api(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.repl}/complete`), { quantity: 15 })).status).toBe(422);
    const done = ok(await h.api<Task>(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${s.repl}/complete`), { quantity: 15, shortReason: 'Tote full' }));
    expect(done).toMatchObject({ status: 'done', doneQty: 15, shortReason: 'Tote full' });
    expect(await bin(s.b, s.za2)).toBe(15);
    expect(await bin(s.b, s.zb1)).toBe(35);
    const rerun = ok(await h.api<{ created: unknown[] }>(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/generate'), { warehouseId: s.wh, kinds: ['replenish'] }));
    expect(rerun.created).toHaveLength(0);
  });

  it('only plans moves against stock that is free, and supervisors can cancel', async () => {
    const { admin, employee } = h.tenant;
    const path = h.ws(h.tenant, '/warehouse-tasks');
    const body = { warehouseId: s.wh, itemId: s.a, fromLocationId: s.za1, toLocationId: s.zb2 };
    expect((await h.api(admin, 'POST', path, { ...body, quantity: 20 })).status).toBe(422);
    const first = ok(await h.api<Task>(admin, 'POST', path, { ...body, quantity: 4, assignTo: employee.userId }));
    expect(first).toMatchObject({ status: 'assigned', assignedTo: employee.userId, zoneId: s.za });
    expect((await h.api(admin, 'POST', path, { ...body, quantity: 7 })).status).toBe(422);
    expect((await h.api(employee, 'POST', path, { ...body, quantity: 1 })).status).toBe(403);
    const cancelled = ok(await h.api<Task>(admin, 'POST', h.ws(h.tenant, `/warehouse-tasks/${first.id}/cancel`), { reason: 'Re-slotting postponed' }));
    expect(cancelled.status).toBe('cancelled');
    expect(await bin(s.a, s.za1)).toBe(10);
  });

  it('never gives two operators the same task', async () => {
    const { admin, employee } = h.tenant;
    const path = h.ws(h.tenant, '/warehouse-tasks');
    const body = { warehouseId: s.wh, itemId: s.a, fromLocationId: s.za1, toLocationId: s.za2 };
    ok(await h.api(admin, 'POST', path, { ...body, quantity: 2 }));
    ok(await h.api(admin, 'POST', path, { ...body, quantity: 3 }));
    const [x, y] = await Promise.all([
      h.api<{ task: Task | null }>(employee, 'POST', h.ws(h.tenant, '/warehouse-tasks/next'), { warehouseId: s.wh }),
      h.api<{ task: Task | null }>(admin, 'POST', h.ws(h.tenant, '/warehouse-tasks/next'), { warehouseId: s.wh }),
    ]);
    expect(x.body.task && y.body.task).toBeTruthy();
    expect(x.body.task!.id).not.toBe(y.body.task!.id);

    const summary = ok(await h.api<{ zones: { zoneId: string | null; live: number }[]; operators: { userId: string; live: number }[] }>(
      admin, 'GET', h.ws(h.tenant, `/warehouse-tasks/summary?warehouseId=${s.wh}`),
    ));
    expect(summary.zones.find((z) => z.zoneId === s.za)?.live).toBe(2);
    expect(summary.operators.map((o) => o.userId).sort()).toEqual([admin.userId, employee.userId].sort());
  });

  it('keeps tasks inside their tenant', async () => {
    expect((await h.api(h.other.admin, 'GET', h.ws(h.tenant, `/warehouse-tasks/${s.putaway}`))).status).toBeGreaterThanOrEqual(403);
    const theirs = ok(await h.api<{ items: unknown[] }>(h.other.admin, 'GET', h.ws(h.other, '/warehouse-tasks?status=done')));
    expect(theirs.items).toEqual([]);
    expect((await h.api(h.other.employee, 'GET', h.ws(h.other, '/warehouse-tasks'))).status).toBe(403);
  });
});
