import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

describe('supply Idempotency-Key', () => {
  it('runs a retried stock document once, replays the response and rejects a reused key with a new body', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'IDEM-WH', name: 'Idem WH' })).id;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'IDEM-1', name: 'Idem', stockUomId: uom, standardCost: 1 })).id;
    const body = { warehouseId: wh, reasonCode: 'opening', reason: 'Opening balance', lines: [{ itemId: item, qtyDelta: 5, unitCost: 1 }] };
    const key = { 'Idempotency-Key': `adj-${randomUUID()}` };
    const url = h.ws(h.tenant, '/adjustments');

    const first = await h.api<{ id: string }>(admin, 'POST', url, body, key);
    expect(first.status).toBe(201);
    const [second, third] = await Promise.all([h.api<{ id: string }>(admin, 'POST', url, body, key), h.api<{ id: string }>(admin, 'POST', url, body, key)]);
    for (const retry of [second, third]) {
      expect(retry.status).toBe(201);
      expect(retry.body.id).toBe(first.body.id);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');
    }
    const docs = await h.admin.query(`SELECT 1 FROM scm_stock_adjustment_lines WHERE item_id = $1`, [item]);
    expect(docs.rowCount).toBe(1);

    const reused = await h.api(admin, 'POST', url, { ...body, reason: 'Something else' }, key);
    expect(reused.status).toBe(422);

    // Without a key, the same body is a new document as before.
    ok(await h.api(admin, 'POST', url, body));
    expect((await h.admin.query(`SELECT 1 FROM scm_stock_adjustment_lines WHERE item_id = $1`, [item])).rowCount).toBe(2);

    // Keys are per user: another user's identical key does not replay the admin's response.
    const other = await h.api(h.tenant.approver, 'POST', url, body, key);
    expect(other.headers.get('idempotent-replayed')).toBeNull();
  });
});
