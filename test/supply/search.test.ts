import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { contains } from '../../src/supply/common.js';
import { createHarness, type Harness } from './harness.js';

describe('contains', () => {
  it('wraps the term and escapes LIKE metacharacters', () => {
    expect(contains('lap')).toBe('%lap%');
    expect(contains('50%')).toBe('%50\\%%');
    expect(contains('A_1')).toBe('%A\\_1%');
    expect(contains('C:\\x')).toBe('%C:\\\\x%');
  });
});

describe('supply search', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  }, 60_000);

  const ok = <T,>(res: { status: number; body: T }): T => {
    if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  it('matches % and _ literally in item, vendor and global searches', async () => {
    const { admin } = h.tenant;
    const uom = ok(await h.api<{ items: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms'))).items[0]!.id;
    for (const [sku, name] of [['SRCH-A_1', 'Widget 50% off'], ['SRCH-AB1', 'Widget 500 pack']]) {
      ok(await h.api(admin, 'POST', h.ws(h.tenant, '/items'), { sku, name, stockUomId: uom }));
    }
    const items = async (q: string) =>
      ok(await h.api<{ items: { sku: string }[] }>(admin, 'GET', h.ws(h.tenant, `/items?q=${encodeURIComponent(q)}`))).items.map((i) => i.sku).sort();

    expect(await items('SRCH-')).toEqual(['SRCH-AB1', 'SRCH-A_1']);
    expect(await items('50%')).toEqual(['SRCH-A_1']);
    expect(await items('A_1')).toEqual(['SRCH-A_1']);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/vendors'), { name: 'Under_score Traders', email: 'us@search.test' }));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/vendors'), { name: 'UnderXscore Traders', email: 'ux@search.test' }));
    const vendors = ok(await h.api<{ items: { name: string }[] }>(admin, 'GET', h.ws(h.tenant, `/vendors?q=${encodeURIComponent('Under_score')}`))).items.map((v) => v.name);
    expect(vendors).toEqual(['Under_score Traders']);

    const global = ok(await h.api<{ hits: { title: string }[] }>(admin, 'GET', h.ws(h.tenant, `/search?q=${encodeURIComponent('50%')}`))).hits;
    expect(global.some((x) => x.title.includes('Widget 50% off'))).toBe(true);
    expect(global.some((x) => x.title.includes('Widget 500 pack'))).toBe(false);
  });
});
