import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;
let cash: string;
let revenue: string;

const fin = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/finance${rest}`;

let codeCounter = 0;
async function account(accountType: string, workspaceId = h.workspaceId) {
  const res = await h.as(h.admin).post(fin('/accounts', workspaceId), { code: `E2E-${++codeCounter}`, name: `E2E ${accountType} ${codeCounter}`, accountType });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const lines = (debitAccount: string, creditAccount: string, amount: number) => [
  { accountId: debitAccount, debit: amount },
  { accountId: creditAccount, credit: amount },
];

async function draft(amount = 100, user: TestUser = accountant) {
  const res = await h.as(user).post(fin('/journals'), { entryDate: '2026-12-15', memo: 'E2E entry', lines: lines(cash, revenue, amount) });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const status = async (id: string) =>
  (await h.db.query<{ status: string }>(`SELECT status FROM fin_journal_entries WHERE id = $1`, [id])).rows[0]?.status;

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [ws]);
  }
  accountant = await h.seedUser({ label: 'fin-accountant', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  cash = await account('asset');
  revenue = await account('revenue');
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps the books away from employees', async () => {
    expect((await h.anon.get(fin('/journals'))).status).toBe(401);
    expect((await h.as(h.member).get(fin('/journals'))).status).toBe(403);
    expect((await h.as(h.member).get(fin('/reports/trial-balance'))).status).toBe(403);
  });

  it('needs the finance product enabled', async () => {
    const off = await h.seedWorkspace('fin-off');
    await h.db.query(`DELETE FROM core_workspace_products WHERE workspace_id = $1 AND product_key = 'fin'`, [off]);
    const res = await h.as(h.admin).get(fin('/journals', off));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PRODUCT_DISABLED');
  });

  it('serves the dashboard, accounts, sub-ledgers and settings', async () => {
    for (const path of ['/dashboard', '/accounts', '/receivables', '/payables', '/expenses', '/settings']) {
      expect((await h.as(accountant).get(fin(path))).status, path).toBe(200);
    }
  });
});

describe('chart of accounts', () => {
  it('refuses duplicate codes and bad types', async () => {
    const code = `E2E-DUP-${Date.now() % 100000}`;
    expect((await h.as(h.admin).post(fin('/accounts'), { code, name: 'E2E dup', accountType: 'asset' })).status).toBe(201);
    expect((await h.as(h.admin).post(fin('/accounts'), { code, name: 'E2E dup 2', accountType: 'asset' })).status).toBe(409);
    expect((await h.as(h.admin).post(fin('/accounts'), { code: 'E2E-X', name: 'E2E bad', accountType: 'magic' })).status).toBe(422);
  });

  it('locks an account type once it has postings', async () => {
    const used = await account('asset');
    const res = await h.as(accountant).post(fin('/journals'), { entryDate: '2026-12-15', lines: lines(used, revenue, 5), post: true });
    expect(res.status).toBe(201);
    expect((await h.as(h.admin).patch(fin(`/accounts/${used}`), { accountType: 'expense' })).status).toBe(422);
  });
});

describe('journals', () => {
  it('drafts, edits, posts and reverses an entry', async () => {
    const id = await draft(100);
    expect(await status(id)).toBe('draft');
    expect((await h.as(accountant).patch(fin(`/journals/${id}`), { lines: lines(cash, revenue, 250) })).status).toBe(200);
    expect((await h.as(accountant).post(fin(`/journals/${id}/post`))).status).toBe(200);
    expect(await status(id)).toBe('posted');

    expect((await h.as(accountant).patch(fin(`/journals/${id}`), { memo: 'tamper' })).status).toBe(422);
    expect((await h.as(accountant).delete(fin(`/journals/${id}`))).status).toBe(422);
    expect((await h.as(accountant).post(fin(`/journals/${id}/post`))).status).toBe(422);

    const reversed = await h.as(accountant).post(fin(`/journals/${id}/reverse`), { entryDate: '2026-12-16' });
    expect(reversed.status).toBe(201);
    expect(await status(id)).toBe('reversed');
    const mirror = (
      await h.db.query<{ debit: string; credit: string; account_id: string }>(
        `SELECT account_id, debit::text, credit::text FROM fin_journal_lines WHERE entry_id = $1 ORDER BY line_no`,
        [reversed.body.id],
      )
    ).rows;
    expect(mirror.map((l) => [l.account_id, Number(l.debit), Number(l.credit)])).toEqual([
      [cash, 0, 250],
      [revenue, 250, 0],
    ]);
    expect((await h.as(accountant).post(fin(`/journals/${id}/reverse`), {})).status).toBe(422);
  });

  it('rejects unbalanced, one-sided and double-sided entries', async () => {
    const post = (body: unknown) => h.as(accountant).post(fin('/journals'), body);
    expect((await post({ entryDate: '2026-12-15', lines: [{ accountId: cash, debit: 10 }, { accountId: revenue, credit: 9 }] })).status).toBe(422);
    expect((await post({ entryDate: '2026-12-15', lines: [{ accountId: cash, debit: 10, credit: 10 }, { accountId: revenue, credit: 0 }] })).status).toBe(422);
    expect((await post({ entryDate: '2026-12-15', lines: [{ accountId: cash, debit: 10 }] })).status).toBe(422);
    expect((await post({ entryDate: '2026-12-15', lines: [{ accountId: cash, debit: -10 }, { accountId: revenue, credit: -10 }] })).status).toBe(422);
  });

  it('refuses accounts from another workspace when creating', async () => {
    const foreign = await account('asset', h.otherWorkspaceId);
    const res = await h.as(h.admin).post(fin('/journals'), { entryDate: '2026-12-15', lines: lines(foreign, revenue, 10) });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('FIN_UNKNOWN_ACCOUNT');
  });

  it('editing a draft cannot move its lines onto another workspace\'s accounts', async () => {
    const books = await h.seedWorkspace('fin-books');
    const mine = await account('revenue', books);
    const own = await account('asset', books);
    const foreign = await account('asset', h.otherWorkspaceId);
    const created = await h.as(h.admin).post(fin('/journals', books), { entryDate: '2026-12-15', lines: lines(own, mine, 10) });
    const id: string = created.body.id;
    await h.as(h.admin).patch(fin(`/journals/${id}`, books), { lines: lines(foreign, mine, 10) });
    await h.as(h.admin).post(fin(`/journals/${id}/post`, books));
    const tb = await h.as(h.admin).get(fin('/reports/trial-balance?asOf=2026-12-31', books));
    expect(tb.body.totals.balanced).toBe(true);
  });

  it('keeps journals inside their workspace', async () => {
    const id = await draft(10);
    expect((await h.as(h.admin).get(fin(`/journals/${id}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).post(fin(`/journals/${id}/post`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).delete(fin(`/journals/${id}`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('honours the period lock', async () => {
    expect((await h.as(h.admin).patch(fin('/settings'), { lockDate: '2026-11-30' })).status).toBe(200);
    const locked = await h.as(accountant).post(fin('/journals'), { entryDate: '2026-11-15', lines: lines(cash, revenue, 1), post: true });
    expect(locked.status).toBe(422);
    expect(locked.body.code).toBe('FIN_PERIOD_LOCKED');
    expect((await h.as(h.admin).patch(fin('/settings'), { lockDate: null })).status).toBe(200);
  });
});

describe('reports', () => {
  it('keeps the trial balance and balance sheet balanced', async () => {
    const tb = await h.as(accountant).get(fin('/reports/trial-balance?asOf=2026-12-31'));
    expect(tb.status).toBe(200);
    expect(tb.body.totals.balanced).toBe(true);
    const bs = await h.as(accountant).get(fin('/reports/balance-sheet?asOf=2026-12-31'));
    expect(bs.status).toBe(200);
    expect((await h.as(accountant).get(fin('/reports/profit-and-loss?from=2026-12-01&to=2026-12-31'))).status).toBe(200);
    expect((await h.as(accountant).get(fin(`/reports/account-ledger?accountId=${cash}`))).status).toBe(200);
  });
});
