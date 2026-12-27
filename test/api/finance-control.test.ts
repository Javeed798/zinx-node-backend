import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;

const fin = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/finance${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  accountant = await h.seedUser({ label: 'fin-control', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

describe('finance control', () => {
  it('opens the CFO cockpit from live books', async () => {
    const res = await h.as(accountant).get(fin('/cockpit'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.kpis).toMatchObject({ cash: expect.any(Number), dso: expect.any(Number) });
    expect(res.body.closeHealth.score).toBeGreaterThanOrEqual(0);
  });

  it('capitalizes an asset and posts depreciation', async () => {
    const created = await h.as(accountant).post(fin('/assets'), {
      name: 'Laptop fleet', cost: 3600, salvage: 0, usefulLifeMonths: 36, acquiredOn: '2026-01-15', method: 'straight_line',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const dep = await h.as(accountant).post(fin('/assets/depreciate'), { through: '2026-03-31' });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    expect(dep.body.posted).toBeGreaterThan(0);
    const list = await h.as(accountant).get(fin('/assets'));
    expect(list.body.items[0].accumulated).toBeGreaterThan(0);
  });

  it('saves a tax code and files a return from the ledger', async () => {
    const code = await h.as(accountant).post(fin('/tax/codes'), { code: `VAT-${Date.now() % 10000}`, name: 'Standard VAT', kind: 'vat', rate: 20 });
    expect(code.status, JSON.stringify(code.body)).toBe(201);
    const filed = await h.as(accountant).post(fin('/tax/returns'), { periodStart: '2026-01-01', periodEnd: '2026-03-31' });
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect(filed.body.status).toBe('filed');
  });

  it('saves GST settings and returns localization boxes', async () => {
    const saved = await h.as(accountant).patch(fin('/tax/settings'), {
      regime: 'IN', gstin: '29AAAAA0000A1Z5', homeState: 'KA', homeCountry: 'IN', einvoiceEnabled: true,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.settings.gstin).toBe('29AAAAA0000A1Z5');
    const preview = await h.as(accountant).get(fin('/tax/preview?periodStart=2026-01-01&periodEnd=2026-12-31'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.regime).toBe('IN');
    expect(preview.body.boxes['3.1a_output']).toEqual(expect.any(Number));
  });

  it('opens and certifies a balanced account reconciliation', async () => {
    const accounts = await h.as(h.admin).get(fin('/accounts'));
    const cash = accounts.body.items.find((a: { code: string }) => a.code === '1000') ?? accounts.body.items[0];
    const opened = await h.as(accountant).post(fin('/reconciliations'), { accountId: cash.id, periodEnd: '2026-03-31' });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const prepared = await h.as(accountant).post(fin(`/reconciliations/${opened.body.id}/prepare`), {
      items: [{ description: 'GL support', amount: opened.body.glBalance }],
    });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    const certified = await h.as(accountant).post(fin(`/reconciliations/${opened.body.id}/certify`), {});
    expect(certified.status, JSON.stringify(certified.body)).toBe(200);
    expect(certified.body.status).toBe('certified');
  });

  it('reads budget control before any control settings have been saved', async () => {
    const res = await h.as(accountant).get(fin('/budget-control'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.mode).toBe('warn');
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  it('holds a large journal for approval when the control is on', async () => {
    expect((await h.as(h.admin).patch(fin('/control/settings'), { requireJournalApproval: true, journalApprovalThreshold: 50 })).status).toBe(200);
    const accounts = await h.as(h.admin).get(fin('/accounts'));
    const cash = accounts.body.items.find((a: { accountType: string }) => a.accountType === 'asset');
    const revenue = accounts.body.items.find((a: { accountType: string }) => a.accountType === 'revenue');
    const draft = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-12-20', post: true, lines: [{ accountId: cash.id, debit: 80 }, { accountId: revenue.id, credit: 80 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.pendingApproval).toBe(true);
    const queue = await h.as(accountant).get(fin('/approvals'));
    expect(queue.body.items.some((row: { status: string }) => row.status === 'pending')).toBe(true);
    await h.as(h.admin).patch(fin('/control/settings'), { requireJournalApproval: false, journalApprovalThreshold: 0 });
  });

  it('blocks an expense journal that would exceed the primary budget', async () => {
    const accounts = await h.as(h.admin).get(fin('/accounts'));
    const cash = accounts.body.items.find((a: { accountType: string }) => a.accountType === 'asset');
    const expense = accounts.body.items.find((a: { code: string }) => a.code === '6300') ?? accounts.body.items.find((a: { accountType: string }) => a.accountType === 'expense');
    const plan = await h.as(h.admin).post(fin('/plans'), { name: `Budget ${Date.now()}`, kind: 'budget', fiscalYear: 2026 });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const saved = await h.as(h.admin).put(fin(`/plans/${plan.body.id}/cells`), {
      cells: [{ accountId: expense.id, period: '2026-04-01', amount: 10 }],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await h.db.query(`UPDATE fin_plans SET status = 'approved', is_primary = true WHERE id = $1`, [plan.body.id]);
    expect((await h.as(h.admin).patch(fin('/control/settings'), { budgetControlMode: 'block' })).status).toBe(200);
    const blocked = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-12-20', post: true, lines: [{ accountId: expense.id, debit: 25 }, { accountId: cash.id, credit: 25 }],
    });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
    expect(blocked.body.code).toBe('FIN_BUDGET_BLOCK');
    await h.as(h.admin).patch(fin('/control/settings'), { budgetControlMode: 'warn' });
  });
});
