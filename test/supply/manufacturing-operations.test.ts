import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
const s: Record<string, string> = {};

function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}
async function onHand(itemId: string, batchId?: string) {
  const rows = await h.admin.query<{ q: number }>(
    `SELECT coalesce(sum(on_hand), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1 AND ($2::uuid IS NULL OR batch_id = $2)`,
    [itemId, batchId ?? null],
  );
  return rows.rows[0]?.q ?? 0;
}
type Order = { id: string; number: string; status: string; bomId: string; operations: { id: string; name: string; status: string; workCenterId: string }[] };
const order = async (id: string) => ok(await h.api<Order>(h.tenant.admin, 'GET', h.mfg(h.tenant, `/orders/${id}`)));

beforeAll(async () => {
  h = await createHarness();
  const { admin } = h.tenant;
  s.uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
  s.wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'MFG', name: 'Plant store', isDefault: true })).id;
  s.rm = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'MFG-RM', name: 'Steel bar', stockUomId: s.uom, standardCost: 2 })).id;
  s.fg = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'MFG-FG', name: 'Shaft', stockUomId: s.uom, standardCost: 10, trackBatch: true })).id;
  const adj = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/adjustments'), {
    warehouseId: s.wh, reasonCode: 'opening', reason: 'Opening balance', submit: true, lines: [{ itemId: s.rm, qtyDelta: 100, unitCost: 2 }],
  }));
  await h.approveAll(h.tenant, adj.id);
  expect(await onHand(s.rm)).toBe(100);

  const vendor = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
    name: 'Plating Co', email: 'plating@supply.test', taxId: 'TAX-P', bankDetails: { accountNumber: '9', bankName: 'Bank' },
  }));
  ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${vendor.id}/submit`)));
  await h.approveAll(h.tenant, vendor.id);
  s.vendor = vendor.id;

  s.wc = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/work-centers'), { code: 'LATHE', name: 'Lathe', costPerHour: 60, hoursPerDay: 8 })).id;
  s.sub = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/work-centers'), { code: 'PLATE', name: 'Outside plating', kind: 'subcontract' })).id;
  const bom = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/boms'), {
    itemId: s.fg, components: [{ itemId: s.rm, quantity: 2 }],
    operations: [{ name: 'Turning', workCenterId: s.wc, runMinutes: 6 }, { name: 'Plating', workCenterId: s.sub }],
  }));
  ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/boms/${bom.id}/activate`), { makeDefault: true }));
  s.bom = bom.id;

  ok(await h.api(admin, 'POST', h.mfg(h.tenant, '/inspection-plans'), {
    name: 'Final shaft inspection', itemId: s.fg, trigger: 'final',
    checks: [{ characteristic: 'Diameter', kind: 'measure', target: 10, lowerLimit: 9.9, upperLimit: 10.1, unit: 'mm' }],
  }));
}, 120_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('manufacturing operations', () => {
  it('raises the final inspection when an order is released', async () => {
    const { admin } = h.tenant;
    const o = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/orders'), { itemId: s.fg, quantity: 5, warehouseId: s.wh, release: true }));
    s.order = o.id;
    const quality = ok(await h.api<{ id: string; status: string; trigger: string }[]>(admin, 'GET', h.mfg(h.tenant, `/orders/${o.id}/quality`)));
    expect(quality).toHaveLength(1);
    expect(quality[0]).toMatchObject({ status: 'pending', trigger: 'final' });
    s.check = quality[0]!.id;
  });

  it('times shop-floor work, blocks starts during downtime and requires a scrap reason', async () => {
    const { admin, approver } = h.tenant;
    const turning = (await order(s.order)).operations.find((op) => op.name === 'Turning')!;
    s.turning = turning.id;
    const terminal = ok(await h.api<{ queue: { id: string }[]; reasons: { id: string; kind: string; code: string }[] }>(admin, 'GET', h.mfg(h.tenant, `/shop-floor?workCenterId=${s.wc}`)));
    expect(terminal.queue.map((q) => q.id)).toContain(turning.id);
    const breakdown = terminal.reasons.find((r) => r.kind === 'downtime' && r.code === 'BRK')!;
    const scrapReason = terminal.reasons.find((r) => r.kind === 'scrap')!;

    const timer = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, `/shop-floor/operations/${turning.id}/start`), { kind: 'run' }));
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/shop-floor/operations/${turning.id}/start`), {})).status).toBe(409);
    expect((await order(s.order)).status).toBe('in_progress');

    const down = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/downtime'), { workCenterId: s.wc, reasonId: breakdown.id }));
    const blocked = await h.api<{ code: string }>(approver, 'POST', h.mfg(h.tenant, `/shop-floor/operations/${turning.id}/start`), {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('MFG_WORK_CENTER_DOWN');
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/downtime/${down.id}/end`), {}));

    const running = ok(await h.api<{ mine: { id: string }[] }>(admin, 'GET', h.mfg(h.tenant, '/shop-floor'))).mine;
    const logId = running[0]?.id ?? ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, `/shop-floor/operations/${turning.id}/start`), {})).id;
    expect(logId).toBeTruthy();
    void timer;

    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/shop-floor/logs/${logId}/stop`), { goodQty: 4, scrapQty: 1 })).status).toBe(422);
    const stopped = ok(await h.api<{ finished: boolean }>(admin, 'POST', h.mfg(h.tenant, `/shop-floor/logs/${logId}/stop`), {
      goodQty: 4, scrapQty: 1, scrapReasonId: scrapReason.id, finish: true,
    }));
    expect(stopped.finished).toBe(true);
    const op = (await order(s.order)).operations.find((o) => o.id === turning.id)!;
    expect(op.status).toBe('done');
    const ops = await h.admin.query<{ good: number; scrap: number }>(`SELECT good_qty::float AS good, scrap_qty::float AS scrap FROM mfg_order_operations WHERE id = $1`, [turning.id]);
    expect(ops.rows[0]).toEqual({ good: 4, scrap: 1 });

    const downtime = ok(await h.api<{ items: { id: string; endedAt: string | null }[] }>(admin, 'GET', h.mfg(h.tenant, `/downtime?workCenterId=${s.wc}`)));
    expect(downtime.items.find((d) => d.id === down.id)?.endedAt).toBeTruthy();
  });

  it('subcontracts an operation and charges what comes back', async () => {
    const { admin } = h.tenant;
    const plating = (await order(s.order)).operations.find((op) => op.name === 'Plating')!;
    const wrong = await h.api(admin, 'POST', h.mfg(h.tenant, '/subcontracts'), { operationId: s.turning, vendorId: s.vendor, unitPrice: 3 });
    expect([409, 422]).toContain(wrong.status);
    const sco = ok(await h.api<{ id: string; status: string; quantity: number }>(admin, 'POST', h.mfg(h.tenant, '/subcontracts'), { operationId: plating.id, vendorId: s.vendor, unitPrice: 3 }));
    expect(sco.status).toBe('draft');
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/subcontracts/${sco.id}/send`)));
    const received = ok(await h.api<{ status: string }>(admin, 'POST', h.mfg(h.tenant, `/subcontracts/${sco.id}/receive`), { receivedQty: sco.quantity }));
    expect(received.status).toBe('received');
    expect((await order(s.order)).operations.find((op) => op.id === plating.id)!.status).toBe('done');
    const cancel = await h.api(admin, 'POST', h.mfg(h.tenant, `/subcontracts/${sco.id}/cancel`));
    expect(cancel.status).toBe(409);
  });

  it('reports a lot, fails inspection into an NCR, scraps through the ledger and closes with a corrective action', async () => {
    const { admin, employee } = h.tenant;
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/orders/${s.order}/output`), { quantity: 4, scrapQty: 1, batchNo: 'SHAFT-LOT-1', complete: true }));
    const batch = await h.admin.query<{ id: string }>(`SELECT id FROM scm_batches WHERE item_id = $1 AND batch_no = 'SHAFT-LOT-1'`, [s.fg]);
    s.batch = batch.rows[0]!.id;
    expect(await onHand(s.fg, s.batch)).toBe(4);
    expect(await onHand(s.rm)).toBe(90);

    const check = ok(await h.api<{ results: { id: string }[] }>(admin, 'GET', h.mfg(h.tenant, `/quality-checks/${s.check}`)));
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/quality-checks/${s.check}/record`), { results: [], submit: true })).status).toBe(422);
    const failed = ok(await h.api<{ status: string; ncrId: string }>(admin, 'POST', h.mfg(h.tenant, `/quality-checks/${s.check}/record`), {
      results: [{ resultId: check.results[0]!.id, valueNum: 10.4 }], submit: true,
    }));
    expect(failed.status).toBe('failed');
    expect(failed.ncrId).toBeTruthy();
    const ncrId = failed.ncrId;

    const restore = h.grant(employee, { 'manufacturing.ncr': 200 });
    try {
      const denied = await h.api(employee, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/disposition`), { disposition: 'scrap', quantity: 1, batchId: s.batch });
      expect(denied.status).toBe(403);
    } finally {
      restore();
    }

    const ncr = ok(await h.api<{ severity: string; quantity: number }>(admin, 'GET', h.mfg(h.tenant, `/ncrs/${ncrId}`)));
    expect(ncr.severity).toBe('major');
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/disposition`), { disposition: 'scrap', quantity: 1, warehouseId: s.wh, batchId: s.batch }));
    expect(await onHand(s.fg, s.batch)).toBe(3);
    const ledger = await h.admin.query(`SELECT 1 FROM scm_stock_ledger WHERE source_type = 'mfg_ncr' AND source_id = $1 AND quantity < 0`, [ncrId]);
    expect(ledger.rowCount).toBe(1);

    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/close`))).status).toBe(422);
    ok(await h.api(admin, 'PATCH', h.mfg(h.tenant, `/ncrs/${ncrId}`), { rootCause: 'Worn tool insert' }));
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/close`))).status).toBe(422);
    const withAction = ok(await h.api<{ actions: { id: string }[] }>(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/actions`), { kind: 'corrective', description: 'Replace insert every 200 parts' }));
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/close`))).status).toBe(409);
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/actions/${withAction.actions[0]!.id}/done`)));
    const closed = ok(await h.api<{ status: string }>(admin, 'POST', h.mfg(h.tenant, `/ncrs/${ncrId}/close`)));
    expect(closed.status).toBe('closed');
  });

  it('traces the finished lot back to its order and the consumed material', async () => {
    const { admin } = h.tenant;
    type Node = { type: string; ref: string | null; itemSku: string; children: Node[] };
    const back = ok(await h.api<{ root: Node }>(admin, 'GET', h.mfg(h.tenant, `/trace?direction=backward&batchId=${s.batch}`)));
    expect(back.root).toMatchObject({ type: 'lot', ref: 'SHAFT-LOT-1' });
    const made = back.root.children.find((c) => c.type === 'order')!;
    expect(made).toBeTruthy();
    expect(made.children.map((c) => c.itemSku)).toContain('MFG-RM');

    const fwd = ok(await h.api<{ root: Node }>(admin, 'GET', h.mfg(h.tenant, `/trace?direction=forward&orderId=${s.order}`)));
    expect(fwd.root.children.map((c) => c.ref)).toContain('SHAFT-LOT-1');

    const foreign = await h.api(h.other.admin, 'GET', h.mfg(h.other, `/trace?direction=backward&batchId=${s.batch}`));
    expect(foreign.status).toBe(404);
  });

  it('scores OEE with downtime and scrap Pareto', async () => {
    const res = ok(await h.api<{ workCenters: { workCenterId: string; quality: number | null }[]; scrapPareto: { quantity: number }[] }>(
      h.tenant.admin, 'GET', h.mfg(h.tenant, '/oee'),
    ));
    const lathe = res.workCenters.find((w) => w.workCenterId === s.wc)!;
    expect(lathe).toBeTruthy();
    expect(lathe.quality).toBeCloseTo(80, 0);
    expect(res.scrapPareto.reduce((sum, r) => sum + r.quantity, 0)).toBeGreaterThanOrEqual(1);
  });

  it('schedules released work at finite capacity', async () => {
    const { admin } = h.tenant;
    const o = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/orders'), { itemId: s.fg, quantity: 100, warehouseId: s.wh, release: true }));
    const run = ok(await h.api<{ scheduled: number }>(admin, 'POST', h.mfg(h.tenant, '/schedule/run'), {}));
    expect(run.scheduled).toBeGreaterThan(0);
    const rows = await h.admin.query<{ start: Date; end: Date }>(
      `SELECT scheduled_start AS start, scheduled_end AS "end" FROM mfg_order_operations WHERE order_id = $1 AND work_center_id = $2`,
      [o.id, s.wc],
    );
    const bar = rows.rows[0]!;
    expect(bar.start).toBeTruthy();
    // 100 × 6 minutes = 10 hours of work on an 8-hour day must spill into a later day.
    expect(new Date(bar.end).getTime() - new Date(bar.start).getTime()).toBeGreaterThan(10 * 3_600_000);
    const capacity = ok(await h.api<{ centers: { id?: string; workCenterId?: string }[] }>(admin, 'GET', h.mfg(h.tenant, '/capacity')));
    expect(capacity.centers.length).toBeGreaterThan(0);
    ok(await h.api(admin, 'POST', h.mfg(h.tenant, `/orders/${o.id}/cancel`)));
  });

  it('routes a BOM change through approval, swaps the revision and re-points draft orders', async () => {
    const { admin } = h.tenant;
    const draft = ok(await h.api<{ id: string }>(admin, 'POST', h.mfg(h.tenant, '/orders'), { itemId: s.fg, quantity: 2, warehouseId: s.wh }));
    const eco = ok(await h.api<{ id: string; toBomId: string; status: string }>(admin, 'POST', h.mfg(h.tenant, '/change-orders'), {
      fromBomId: s.bom, title: 'Use 3 bars per shaft', changeType: 'design',
    }));
    expect(eco.status).toBe('draft');
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, '/change-orders'), { fromBomId: s.bom, title: 'Second change' })).status).toBe(409);
    expect((await h.api(admin, 'POST', h.mfg(h.tenant, `/change-orders/${eco.id}/submit`))).status).toBe(422);

    ok(await h.api(admin, 'PATCH', h.mfg(h.tenant, `/boms/${eco.toBomId}`), {
      components: [{ itemId: s.rm, quantity: 3 }],
      operations: [{ name: 'Turning', workCenterId: s.wc, runMinutes: 6 }, { name: 'Plating', workCenterId: s.sub }],
    }));
    const submitted = ok(await h.api<{ status: string }>(admin, 'POST', h.mfg(h.tenant, `/change-orders/${eco.id}/submit`)));
    expect(['pending_approval', 'implemented']).toContain(submitted.status);
    await h.approveAll(h.tenant, eco.id);
    const done = ok(await h.api<{ status: string; impact: unknown }>(admin, 'GET', h.mfg(h.tenant, `/change-orders/${eco.id}`)));
    expect(done.status).toBe('implemented');

    const boms = await h.admin.query<{ id: string; status: string }>(`SELECT id, status FROM mfg_boms WHERE id = ANY($1::uuid[])`, [[s.bom, eco.toBomId]]);
    expect(Object.fromEntries(boms.rows.map((b) => [b.id, b.status]))).toEqual({ [s.bom]: 'archived', [eco.toBomId]: 'active' });
    expect((await order(draft.id)).bomId).toBe(eco.toBomId);
    const req = await h.admin.query<{ q: number }>(`SELECT required_qty::float AS q FROM mfg_order_materials WHERE order_id = $1 AND item_id = $2`, [draft.id, s.rm]);
    expect(req.rows[0]?.q).toBe(6);

    const foreign = await h.api(h.other.admin, 'GET', h.mfg(h.other, `/change-orders/${eco.id}`));
    expect(foreign.status).toBe(404);
  });

  it('finds where a component is used and rolls up cost', async () => {
    const { admin } = h.tenant;
    const used = ok(await h.api<{ rows: { itemId: string; status: string; perUnit: number }[] }>(admin, 'GET', h.mfg(h.tenant, `/items/${s.rm}/where-used`)));
    expect(used.rows.find((r) => r.itemId === s.fg && r.status === 'active')?.perUnit).toBe(3);
    const rollup = ok(await h.api<{ items: { itemId: string; rolledUnit: number }[] }>(admin, 'GET', h.mfg(h.tenant, '/costing?q=MFG-FG')));
    const fg = rollup.items.find((i) => i.itemId === s.fg)!;
    expect(fg).toBeTruthy();
    // 3 bars × 2 + 6 minutes of lathe at 60/h.
    expect(fg.rolledUnit).toBeCloseTo(12, 2);
  });
});
