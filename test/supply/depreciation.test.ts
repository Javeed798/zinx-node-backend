import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { depreciationSchedule } from '../../src/supply/services/asset.service.js';
import { createHarness, type Harness } from './harness.js';

describe('depreciationSchedule', () => {
  const asset = { cost: 1200, salvage: 0, life: 12, method: 'straight_line', accumulated: 0, from: '2025-12-31' };

  it('posts one straight-line period per month end through the cut-off', () => {
    const s = depreciationSchedule(asset, '2026-03-31');
    expect(s.periods.map((p) => [p.periodEnd, p.amount, p.accumulated])).toEqual([
      ['2026-01-31', 100, 100],
      ['2026-02-28', 100, 200],
      ['2026-03-31', 100, 300],
    ]);
    expect(s.through).toBe('2026-03-31');
  });

  it('stops at salvage and marks a fully depreciated asset current through the cut-off', () => {
    const s = depreciationSchedule({ ...asset, salvage: 200, life: 2 }, '2026-06-30');
    expect(s.periods.map((p) => p.amount)).toEqual([500, 500]);
    expect(s.accumulated).toBe(1000);
    expect(s.through).toBe('2026-06-30');
  });

  it('applies double-declining balance to the opening value and never goes below salvage', () => {
    const s = depreciationSchedule({ ...asset, method: 'declining_balance', life: 4, salvage: 100 }, '2026-12-31');
    expect(s.periods.map((p) => p.amount)).toEqual([600, 300, 150, 50]);
    expect(s.periods.at(-1)!.closing).toBe(100);
  });

  it('continues from prior accumulated depreciation and posts nothing before the next month end', () => {
    expect(depreciationSchedule({ ...asset, accumulated: 300, from: '2026-03-31' }, '2026-04-30').periods).toEqual([
      { periodEnd: '2026-04-30', opening: 900, amount: 100, closing: 800, accumulated: 400 },
    ]);
    expect(depreciationSchedule({ ...asset, from: '2026-03-31' }, '2026-03-31')).toEqual({ periods: [], accumulated: 0, through: '2026-03-31' });
  });
});

describe('depreciation run', () => {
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

  it('posts every due period in one run and is idempotent on re-run', async () => {
    const { admin } = h.tenant;
    const now = new Date();
    const through = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
    const purchaseDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 10)).toISOString().slice(0, 10);
    const make = async (name: string, usefulLifeMonths: number) =>
      ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/assets'), {
        name, purchaseDate, purchaseValue: 1200, usefulLifeMonths, depreciationMethod: 'straight_line', salvageValue: 0,
      })).id;
    const running = await make('Depreciating laptop', 12);
    const done = await make('Short-lived tablet', 2);

    const run = () => h.api<{ result?: Record<string, unknown> }>(admin, 'POST', h.ws(h.tenant, '/automation/rules/depreciation/run'));
    ok(await run());
    const periods = await h.admin.query<{ assetId: string; n: number; total: number }>(
      `SELECT asset_id AS "assetId", count(*)::int AS n, sum(amount)::float AS total FROM scm_asset_depreciation WHERE asset_id = ANY($1::uuid[]) GROUP BY asset_id`,
      [[running, done]],
    );
    const by = new Map(periods.rows.map((r) => [r.assetId, r]));
    expect(by.get(running)).toMatchObject({ n: 3, total: 300 });
    expect(by.get(done)).toMatchObject({ n: 2, total: 1200 });

    const assets = await h.admin.query<{ id: string; current: number; through: string }>(
      `SELECT id, current_value::float AS current, depreciated_through::text AS through FROM peo_assets WHERE id = ANY($1::uuid[])`,
      [[running, done]],
    );
    const a = new Map(assets.rows.map((r) => [r.id, r]));
    expect(a.get(running)).toMatchObject({ current: 900, through });
    expect(a.get(done)).toMatchObject({ current: 0, through });

    ok(await run());
    const again = await h.admin.query(`SELECT 1 FROM scm_asset_depreciation WHERE asset_id = ANY($1::uuid[])`, [[running, done]]);
    expect(again.rowCount).toBe(5);
  });
});
