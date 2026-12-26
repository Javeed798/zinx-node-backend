import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let planner: TestUser;
let revenue: string;
let expense: string;
let cash: string;

const fin = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/finance${rest}`;
const stamp = Date.now() % 1e6;

let codeCounter = 0;
async function account(accountType: string) {
  const res = await h.as(h.admin).post(fin('/accounts'), { code: `PL-${++codeCounter}`, name: `E2E ${accountType} ${codeCounter}`, accountType });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function post(entryDate: string, debit: string, credit: string, amount: number) {
  const res = await h.as(h.admin).post(fin('/journals'), { entryDate, post: true, lines: [{ accountId: debit, debit: amount }, { accountId: credit, credit: amount }] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function plan(body: Record<string, unknown>) {
  const res = await h.as(planner).post(fin('/plans'), body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; seeded: number };
}

const cell = (detail: { rows: { accountId: string; cells: Record<string, number> }[] }, accountId: string, period: string) =>
  detail.rows.find((r) => r.accountId === accountId)?.cells[period];

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  planner = await h.seedUser({ label: 'fin-plan', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  expect((await h.as(h.admin).patch(fin('/settings'), { fiscalYearStartMonth: 1 })).status).toBe(200);
  revenue = await account('revenue');
  expense = await account('expense');
  cash = await account('asset');
  await post('2026-03-10', cash, revenue, 500);
  await post('2026-03-15', expense, cash, 300);
  await post('2026-06-15', expense, cash, 100);
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps planning away from employees', async () => {
    for (const path of ['/plans', '/plans/variance']) {
      expect((await h.as(h.member).get(fin(path))).status, path).toBe(403);
      expect((await h.as(planner).get(fin(path))).status, path).toBe(200);
    }
  });
});

describe('building a budget', () => {
  let id: string;

  it('edits monthly cells, spreads annual amounts and refuses months outside the year', async () => {
    id = (await plan({ name: `FY27 budget ${stamp}`, fiscalYear: 2027 })).id;
    const saved = await h.as(planner).put(fin(`/plans/${id}/cells`), { cells: [{ accountId: revenue, period: '2027-01-01', amount: 1000 }] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const outside = await h.as(planner).put(fin(`/plans/${id}/cells`), { cells: [{ accountId: revenue, period: '2026-12-01', amount: 1 }] });
    expect(outside.status).toBe(422);
    expect(outside.body.code).toBe('FIN_PLAN_PERIOD');

    const even = await h.as(planner).post(fin(`/plans/${id}/spread`), { accountId: expense, total: 1000, method: 'even' });
    expect(even.status).toBe(200);
    expect(even.body.amounts.reduce((s: number, a: number) => s + a, 0)).toBeCloseTo(1000, 2);

    const seasonal = await h.as(planner).post(fin(`/plans/${id}/spread`), { accountId: expense, total: 800, method: 'seasonal' });
    expect(seasonal.status).toBe(200);
    const detail = (await h.as(planner).get(fin(`/plans/${id}`))).body;
    expect(cell(detail, expense, '2027-03-01')).toBe(600);
    expect(cell(detail, expense, '2027-06-01')).toBe(200);
    expect(cell(detail, expense, '2027-01-01')).toBeUndefined();
    expect(detail.summary).toEqual({ revenue: 1000, expense: 800, netIncome: 200 });

    const adjusted = await h.as(planner).post(fin(`/plans/${id}/adjust`), { pct: 10, accountType: 'expense' });
    expect(adjusted.status).toBe(200);
    expect((await h.as(planner).get(fin(`/plans/${id}`))).body.summary.expense).toBe(880);
  });

  it('goes through the approval engine and becomes read-only', async () => {
    const submitted = await h.as(planner).post(fin(`/plans/${id}/submit`), {});
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.status).toBe('submitted');
    const locked = await h.as(planner).put(fin(`/plans/${id}/cells`), { cells: [{ accountId: revenue, period: '2027-02-01', amount: 5 }] });
    expect(locked.status).toBe(422);
    expect(locked.body.code).toBe('FIN_PLAN_LOCKED');

    const detail = (await h.as(planner).get(fin(`/plans/${id}`))).body;
    const decided = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/approvals/requests/${detail.approval.id}/decide`, { decision: 'approve' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    const after = (await h.as(planner).get(fin(`/plans/${id}`))).body;
    expect(after.status).toBe('approved');

    expect((await h.as(planner).post(fin(`/plans/${id}/primary`), {})).status).toBe(200);
    const removed = await h.as(h.admin).delete(fin(`/plans/${id}`));
    expect(removed.status).toBe(422);

    const version = await h.as(planner).post(fin(`/plans/${id}/version`), {});
    expect(version.status).toBe(201);
    expect(version.body.name).toBe(`FY27 budget ${stamp} v2`);
    const copy = (await h.as(planner).get(fin(`/plans/${version.body.id}`))).body;
    expect(copy.status).toBe('draft');
    expect(copy.summary).toEqual(after.summary);
  });
});

describe('seeding, forecasts and variance', () => {
  let budget: string;

  it('seeds from last year’s actuals with growth', async () => {
    const seeded = await plan({ name: `FY27 from actuals ${stamp}`, fiscalYear: 2027, seed: { method: 'actuals', fiscalYear: 2026, growthPct: 10 } });
    expect(seeded.seeded).toBeGreaterThan(0);
    const detail = (await h.as(planner).get(fin(`/plans/${seeded.id}`))).body;
    expect(cell(detail, revenue, '2027-03-01')).toBe(550);
    expect(cell(detail, expense, '2027-03-01')).toBe(330);
  });

  it('reports budget vs actual with favourable and unfavourable variances', async () => {
    budget = (await plan({ name: `FY26 budget ${stamp}`, fiscalYear: 2026 })).id;
    await h.as(planner).put(fin(`/plans/${budget}/cells`), {
      cells: [
        { accountId: revenue, period: '2026-03-01', amount: 400 },
        { accountId: expense, period: '2026-03-01', amount: 250 },
        { accountId: expense, period: '2026-12-01', amount: 50 },
      ],
    });
    const res = await h.as(planner).get(fin(`/plans/variance?planId=${budget}&from=2026-01-01&to=2026-06-01`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rev = res.body.rows.find((r: { id: string }) => r.id === revenue);
    expect(rev).toMatchObject({ plan: 400, actual: 500, variance: 100, variancePct: 25, favorable: true });
    const exp = res.body.rows.find((r: { id: string }) => r.id === expense);
    expect(exp).toMatchObject({ plan: 250, actual: 400, variance: 150, favorable: false });
    expect(res.body.summary.planNet).toBe(150);
    expect(res.body.summary.actualNet).toBe(100);
    expect(res.body.series).toHaveLength(6);
    expect(res.body.summary.fullYearPlanNet).toBe(100);
  });

  it('rolls a forecast forward with actuals and compares scenarios', async () => {
    const forecast = (await plan({ name: `FY26 forecast ${stamp}`, kind: 'forecast', scenario: 'downside', fiscalYear: 2026, seed: { method: 'plan', planId: budget, adjustPct: -10 } })).id;
    const before = (await h.as(planner).get(fin(`/plans/${forecast}`))).body;
    expect(cell(before, revenue, '2026-03-01')).toBe(360);

    const budgetRefresh = await h.as(planner).post(fin(`/plans/${budget}/forecast`), { actualsThrough: '2026-03-31' });
    expect(budgetRefresh.status).toBe(422);
    const refreshed = await h.as(planner).post(fin(`/plans/${forecast}/forecast`), { actualsThrough: '2026-03-31' });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const after = (await h.as(planner).get(fin(`/plans/${forecast}`))).body;
    expect(cell(after, revenue, '2026-03-01')).toBe(500);
    expect(cell(after, expense, '2026-03-01')).toBe(300);
    expect(cell(after, expense, '2026-12-01')).toBe(45);
    expect(after.actualsThrough).toBe('2026-03-31');

    const compare = await h.as(planner).get(fin(`/plans/compare?planIds=${budget},${forecast}`));
    expect(compare.status).toBe(200);
    expect(compare.body.plans.map((p: { netIncome: number }) => p.netIncome)).toEqual([100, 155]);
    expect(compare.body.series[2][budget]).toBe(150);
  });
});
