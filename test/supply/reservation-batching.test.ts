import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Movement, StockLedger } from '../../src/supply/ledger.js';
import { createHarness, type Harness, type Tenant } from './harness.js';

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

/** Stocks 4 + 6 of a new item in two pickable bins and reserves 8 with an expiry already in the past. */
async function expiredSplitReservation(t: Tenant, prefix: string) {
  const { admin } = t;
  const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(t, '/uoms'))).items[0]!.id;
  const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(t, '/warehouses'), { code: `${prefix}-WH`, name: `${prefix} WH` })).id;
  const bins = [];
  for (const code of ['A1', 'B1']) bins.push(ok(await h.api<{ id: string }>(admin, 'POST', h.ws(t, `/warehouses/${wh}/locations`), { code: `${prefix}-${code}`, kind: 'bin' })).id);
  const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(t, '/items'), { sku: `${prefix}-ITEM`, name: `${prefix} item`, stockUomId: uom, standardCost: 2 })).id;
  const ctx = {
    organizationId: t.organizationId, workspaceId: t.workspaceId, actor: { type: 'user' as const, id: admin.userId },
    settings: { valuationMethod: 'weighted_average' as const, allowNegativeStock: false },
  };
  const receipt = (locationId: string, quantity: number): Movement => ({
    itemId: item, warehouseId: wh, locationId, bucket: 'on_hand', quantity, unitCost: 2, movementType: 'receipt',
    reasonCode: 'receipt', reason: 'seed', sourceType: 'test', sourceId: randomUUID(),
  });
  await h.sql.run((tx) => new StockLedger().post(tx, ctx, [receipt(bins[0]!, 4), receipt(bins[1]!, 6)]));
  const reservation = ok(await h.api<{ reserved: number; reservations: { id: string; quantity: number }[] }>(admin, 'POST', h.ws(t, '/reservations'), {
    itemId: item, warehouseId: wh, quantity: 8, expiresAt: new Date(Date.now() - 60_000).toISOString(),
  }));
  return { item, reservation };
}

const reservedOf = async (item: string) =>
  (await h.admin.query<{ reserved: number }>(`SELECT coalesce(sum(reserved), 0)::float AS reserved FROM scm_stock_balances WHERE item_id = $1`, [item])).rows[0]!.reserved;

describe('batched reservations', () => {
  it('splits a reservation across bins and expires every part in one workspace-scoped posting', async () => {
    const mine = await expiredSplitReservation(h.tenant, 'RSV');
    const theirs = await expiredSplitReservation(h.other, 'RSX');
    expect(mine.reservation.reserved).toBe(8);
    expect(mine.reservation.reservations.map((r) => r.quantity).sort((a, b) => a - b)).toEqual([4, 4]);
    const numbers = await h.admin.query<{ number: string }>(`SELECT number FROM scm_reservations WHERE item_id = $1 ORDER BY number`, [mine.item]);
    expect(numbers.rows[0]!.number).toMatch(/-1$/);
    expect(numbers.rows[1]!.number).toMatch(/-2$/);
    expect(await reservedOf(mine.item)).toBe(8);

    const run = ok(await h.api<{ result?: { released?: number } }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/automation/rules/reservation_expiry/run')));
    expect(JSON.stringify(run)).toContain('"released":2');

    expect(await reservedOf(mine.item)).toBe(0);
    const statuses = await h.admin.query<{ status: string; released: number }>(
      `SELECT status, released_qty::float AS released FROM scm_reservations WHERE item_id = $1`,
      [mine.item],
    );
    expect(statuses.rows.every((r) => r.status === 'expired')).toBe(true);
    expect(statuses.rows.reduce((s, r) => s + r.released, 0)).toBe(8);
    const releases = await h.admin.query(`SELECT 1 FROM scm_stock_ledger WHERE item_id = $1 AND movement_type = 'reservation_release'`, [mine.item]);
    expect(releases.rowCount).toBe(2);

    // The other tenant's expired reservation is untouched by this workspace's run.
    expect(await reservedOf(theirs.item)).toBe(8);
  });

  it('the scheduler honours each workspace’s switch and concurrent passes release each reservation once', async () => {
    const mine = await expiredSplitReservation(h.tenant, 'SCH');
    const theirs = await expiredSplitReservation(h.other, 'SCX');
    const setRule = (workspaceId: string, enabled: boolean) =>
      h.admin.query(`UPDATE scm_automation_rules SET is_enabled = $2, last_run_at = NULL WHERE workspace_id = $1 AND rule_key = 'reservation_expiry'`, [workspaceId, enabled]);
    const both = [h.tenant.workspaceId, h.other.workspaceId];

    await setRule(h.tenant.workspaceId, true);
    await setRule(h.other.workspaceId, false);
    await h.tick(both);
    expect(await reservedOf(mine.item)).toBe(0);
    expect(await reservedOf(theirs.item)).toBe(8);

    await setRule(h.other.workspaceId, true);
    await Promise.all([h.tick(both), h.tick(both)]);
    expect(await reservedOf(theirs.item)).toBe(0);
    const releases = await h.admin.query(`SELECT 1 FROM scm_stock_ledger WHERE item_id = $1 AND movement_type = 'reservation_release'`, [theirs.item]);
    expect(releases.rowCount).toBe(2);
    const runs = await h.admin.query<{ lastRunAt: Date | null }>(
      `SELECT last_run_at AS "lastRunAt" FROM scm_automation_rules WHERE workspace_id = $1 AND rule_key = 'reservation_expiry'`,
      [h.other.workspaceId],
    );
    expect(runs.rows[0]?.lastRunAt).not.toBeNull();
  });
});
