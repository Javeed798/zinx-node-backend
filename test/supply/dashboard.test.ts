import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Movement, StockLedger } from '../../src/supply/ledger.js';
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

describe('supply dashboards', () => {
  it('buckets stock flow per day exactly like the per-day join it replaced', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'DASH-WH', name: 'Dash WH' })).id;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'DASH-1', name: 'Dash', stockUomId: uom, standardCost: 2 })).id;
    const ctx = {
      organizationId: h.tenant.organizationId, workspaceId: h.tenant.workspaceId, actor: { type: 'user' as const, id: admin.userId },
      settings: { valuationMethod: 'weighted_average' as const, allowNegativeStock: false },
    };
    const move = (quantity: number): Movement => ({
      itemId: item, warehouseId: wh, bucket: 'on_hand', quantity, unitCost: 2, movementType: quantity > 0 ? 'receipt' : 'issue',
      reasonCode: quantity > 0 ? 'receipt' : 'issue', reason: 'dash', sourceType: 'test', sourceId: randomUUID(),
    });
    await h.sql.run((tx) => new StockLedger().post(tx, ctx, [move(10)]));
    await h.sql.run((tx) => new StockLedger().post(tx, ctx, [move(-4)]));
    // The ledger is append-only, so history on earlier days (one outside a 7-day window) is
    // appended as backdated copies of the rows just posted.
    const cols = (await h.admin.query<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns
        WHERE table_name = 'scm_stock_ledger' AND column_name NOT IN ('id','seq','occurred_at') AND is_generated = 'NEVER' ORDER BY ordinal_position`,
    )).rows.map((r) => r.c).join(', ');
    await h.admin.query(
      `INSERT INTO scm_stock_ledger (id, occurred_at, ${cols})
       SELECT gen_random_uuid(), occurred_at - make_interval(days => CASE WHEN quantity > 0 THEN 3 ELSE 9 END), ${cols} FROM scm_stock_ledger WHERE item_id = $1`,
      [item],
    );

    for (const days of [7, 14]) {
      const flow = ok(await h.api<{ flow: { day: string; in: number; out: number }[] }>(admin, 'GET', h.ws(h.tenant, `/dashboard?days=${days}`))).flow;
      const legacy = await h.admin.query<{ day: string; in: number; out: number }>(
        `SELECT d::date::text AS day,
                coalesce(sum(l.quantity) FILTER (WHERE l.quantity > 0), 0)::float AS "in",
                coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0), 0)::float AS "out"
           FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') d
           LEFT JOIN scm_stock_ledger l ON l.workspace_id = $1 AND l.bucket = 'on_hand' AND l.occurred_at::date = d::date
          GROUP BY d ORDER BY d`,
        [h.tenant.workspaceId, days],
      );
      expect(flow).toHaveLength(days);
      expect(flow).toEqual(legacy.rows);
    }
  });

  it('never serves cost figures cached for a cost-visible user to a quantity-only one', async () => {
    const res = await h.api<{ totals: { value: number | null } }>(h.tenant.admin, 'GET', h.ws(h.tenant, '/dashboard?days=14'));
    expect(ok(res).totals.value).not.toBeNull();
    const overview = ok(await h.api<{ canSeeCost: boolean; myApprovals: unknown[] }>(h.tenant.admin, 'GET', h.ws(h.tenant, '/overview')));
    expect(overview.canSeeCost).toBe(true);
    expect(Array.isArray(overview.myApprovals)).toBe(true);

    // A stock reader without cost visibility, asking within the cache TTL of the admin's request.
    const restore = h.grant(h.tenant.employee, { 'supply.dashboard': 100, 'supply.stock': 100 });
    try {
      const dash = ok(await h.api<{ totals: { value: number | null }; byWarehouse: { value: number | null }[] }>(h.tenant.employee, 'GET', h.ws(h.tenant, '/dashboard?days=14')));
      expect(dash.totals.value).toBeNull();
      expect(dash.byWarehouse.every((w) => w.value === null)).toBe(true);
      const ov = ok(await h.api<{ canSeeCost: boolean; inventory?: { value: number | null }; procurement?: unknown }>(h.tenant.employee, 'GET', h.ws(h.tenant, '/overview')));
      expect(ov.canSeeCost).toBe(false);
      expect(ov.inventory?.value).toBeNull();
      expect(ov.procurement).toBeUndefined();
    } finally {
      restore();
    }
  });
});
