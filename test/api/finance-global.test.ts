import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;
let base: string;
let revenue: string;
let expense: string;

const fin = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/finance${rest}`;

/** Rates are organization-wide and the harness shares one organization, so every run uses its own codes. */
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const code = () => `X${LETTERS[Math.floor(Math.random() * 26)]}${LETTERS[Math.floor(Math.random() * 26)]}`;
const F1 = code();
const F2 = code();
const F3 = code();

let codeCounter = 0;
async function account(accountType: string, workspaceId = h.workspaceId, extra: Record<string, unknown> = {}) {
  const res = await h.as(h.admin).post(fin('/accounts', workspaceId), { code: `GL-${++codeCounter}`, name: `E2E ${accountType} ${codeCounter}`, accountType, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function rate(fromCurrency: string, toCurrency: string, rateDate: string, value: number, rateType = 'spot') {
  const res = await h.as(h.admin).post(fin('/exchange-rates'), { fromCurrency, toCurrency, rateDate, rate: value, rateType });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [ws]);
  }
  accountant = await h.seedUser({ label: 'fin-global', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const settings = await h.as(h.admin).get(fin('/settings'));
  expect(settings.status).toBe(200);
  base = settings.body.baseCurrency;
  expect((await h.as(h.admin).patch(fin('/settings', h.otherWorkspaceId), { baseCurrency: F3 })).status).toBe(200);
  revenue = await account('revenue');
  expense = await account('expense');
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps global finance away from employees', async () => {
    for (const path of ['/currencies', '/exchange-rates', '/entities', '/intercompany', '/consolidation', '/revaluation']) {
      expect((await h.as(h.member).get(fin(path))).status, path).toBe(403);
      const ok = await h.as(accountant).get(fin(path));
      expect(ok.status, `${path} ${JSON.stringify(ok.body)}`).toBe(200);
    }
  });
});

describe('exchange rates and foreign-currency journals', () => {
  it('converts at the rate on or before the entry date, using the inverse pair when needed', async () => {
    await rate(F1, base, '2026-03-01', 1.5);
    await rate(base, F2, '2026-03-01', 0.5);

    const converted = await h.as(accountant).get(fin(`/fx/convert?from=${F1}&to=${base}&date=2026-03-15&amount=10`));
    expect(converted.status).toBe(200);
    expect(converted.body.converted).toBe(15);

    const tooEarly = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-02-01', currency: F1, lines: [{ accountId: expense, debit: 100 }, { accountId: revenue, credit: 100 }],
    });
    expect(tooEarly.status).toBe(422);
    expect(tooEarly.body.code).toBe('FIN_RATE_MISSING');

    const f1 = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-03-10', currency: F1, lines: [{ accountId: expense, debit: 100 }, { accountId: revenue, credit: 100 }],
    });
    expect(f1.status, JSON.stringify(f1.body)).toBe(201);
    const entry = await h.as(accountant).get(fin(`/journals/${f1.body.id}`));
    expect(entry.body.txnCurrency).toBe(F1);
    expect(entry.body.exchangeRate).toBe(1.5);
    expect(entry.body.total).toBe(150);
    expect(entry.body.lines[0].txnDebit).toBe(100);
    expect(entry.body.lines[0].debit).toBe(150);

    const inverse = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-03-10', currency: F2, lines: [{ accountId: expense, debit: 100 }, { accountId: revenue, credit: 100 }],
    });
    expect(inverse.status).toBe(201);
    expect((await h.as(accountant).get(fin(`/journals/${inverse.body.id}`))).body.total).toBe(200);
  });

  it('keeps entries balanced to the cent after rounding', async () => {
    const res = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-03-10',
      currency: F1,
      exchangeRate: 1.333333,
      lines: [
        { accountId: expense, debit: 33.33 }, { accountId: expense, debit: 33.33 }, { accountId: expense, debit: 33.34 },
        { accountId: revenue, credit: 100 },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const entry = await h.as(accountant).get(fin(`/journals/${res.body.id}`));
    const lines = entry.body.lines as { debit: number; credit: number }[];
    const debit = lines.reduce((s, l) => s + l.debit, 0);
    const credit = lines.reduce((s, l) => s + l.credit, 0);
    expect(Math.round(debit * 100)).toBe(Math.round(credit * 100));
  });

  it('imports rates in bulk and refuses duplicates in one batch', async () => {
    const dup = await h.as(h.admin).post(fin('/exchange-rates/import'), {
      rates: [
        { fromCurrency: F1, toCurrency: base, rateDate: '2026-01-05', rate: 1.4 },
        { fromCurrency: F1, toCurrency: base, rateDate: '2026-01-05', rate: 1.41 },
      ],
    });
    expect(dup.status).toBe(422);
    const ok = await h.as(h.admin).post(fin('/exchange-rates/import'), {
      rates: [
        { fromCurrency: F1, toCurrency: base, rateDate: '2026-01-05', rate: 1.4 },
        { fromCurrency: F1, toCurrency: base, rateDate: '2026-01-05', rate: 1.42, rateType: 'average' },
      ],
    });
    expect(ok.status).toBe(201);
    expect(ok.body.created).toBe(2);
    const again = await h.as(h.admin).post(fin('/exchange-rates/import'), { rates: [{ fromCurrency: F1, toCurrency: base, rateDate: '2026-01-05', rate: 1.43 }] });
    expect(again.body.updated).toBe(1);
    expect((await h.as(h.member).post(fin('/exchange-rates/import'), { rates: [{ fromCurrency: F1, toCurrency: base, rateDate: '2026-01-06', rate: 1 }] })).status).toBe(403);
  });
});

describe('foreign-currency accounts and revaluation', () => {
  let bank: string;

  it('only takes entries in the account currency', async () => {
    bank = await account('asset', h.workspaceId, { currency: F1, subtype: 'bank' });
    const wrong = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-03-12', lines: [{ accountId: bank, debit: 50 }, { accountId: revenue, credit: 50 }],
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe('FIN_ACCOUNT_CURRENCY');
    const right = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-03-12', currency: F1, post: true, lines: [{ accountId: bank, debit: 100 }, { accountId: revenue, credit: 100 }],
    });
    expect(right.status, JSON.stringify(right.body)).toBe(201);
    const accounts = await h.as(accountant).get(fin('/accounts'));
    const row = accounts.body.items.find((a: { id: string }) => a.id === bank);
    expect(row.currency).toBe(F1);
    expect(row.txnBalance).toBe(100);
    expect(row.balance).toBe(150);
  });

  it('posts the unrealized gain at the closing rate and reverses it the next day', async () => {
    await rate(F1, base, '2026-03-31', 1.6);
    const preview = await h.as(accountant).get(fin('/revaluation?asOf=2026-03-31'));
    expect(preview.status).toBe(200);
    const line = preview.body.lines.find((l: { accountId: string }) => l.accountId === bank);
    expect(line.revalued).toBe(160);
    expect(line.adjustment).toBe(10);
    expect(preview.body.missingRates).toEqual([]);

    expect((await h.as(h.member).post(fin('/revaluation'), { asOf: '2026-03-31' })).status).toBe(403);
    const posted = await h.as(h.admin).post(fin('/revaluation'), { asOf: '2026-03-31' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.total).toBe(10);
    expect((await h.as(h.admin).post(fin('/revaluation'), { asOf: '2026-03-31' })).status).toBe(409);

    const atClose = await h.as(accountant).get(fin('/reports/balance-sheet?asOf=2026-03-31'));
    const afterReversal = await h.as(accountant).get(fin('/reports/balance-sheet?asOf=2026-04-01'));
    const bankAt = (body: { assets: { lines: { id: string; amount: number }[] } }) => body.assets.lines.find((l) => l.id === bank)?.amount;
    expect(bankAt(atClose.body)).toBe(160);
    expect(bankAt(afterReversal.body)).toBe(150);
    const entry = await h.as(accountant).get(fin(`/journals/${posted.body.entryId}`));
    expect(entry.body.sourceType).toBe('fin_revaluation');
    expect(entry.body.status).toBe('reversed');
  });
});

describe('entities, intercompany and consolidation', () => {
  let childExpense: string;
  let icId: string;

  it('builds the group tree and refuses cycles', async () => {
    await rate(F3, base, '2026-01-01', 2);
    await rate(F3, base, '2026-01-01', 2, 'average');
    const child = await h.as(h.admin).patch(fin('/entities/current', h.otherWorkspaceId), {
      parentWorkspaceId: h.workspaceId, legalName: 'Subsidiary Ltd', shortCode: `SUB${Date.now() % 1e5}`, ownershipPct: 80,
    });
    expect(child.status, JSON.stringify(child.body)).toBe(200);
    const cycle = await h.as(h.admin).patch(fin('/entities/current'), { parentWorkspaceId: h.otherWorkspaceId });
    expect(cycle.status).toBe(422);
    expect(cycle.body.code).toBe('FIN_PARENT_CYCLE');
    const list = await h.as(accountant).get(fin('/entities'));
    const sub = list.body.items.find((e: { workspaceId: string }) => e.workspaceId === h.otherWorkspaceId);
    expect(sub.parentWorkspaceId).toBe(h.workspaceId);
    expect(sub.accessible).toBe(false);
  });

  it('posts both halves atomically and needs rights in the counterparty', async () => {
    childExpense = await account('expense', h.otherWorkspaceId);
    const body = { toWorkspaceId: h.otherWorkspaceId, txnDate: '2026-05-05', amount: 100, fromAccountId: revenue, toAccountId: childExpense, memo: 'Management fee' };
    const denied = await h.as(accountant).post(fin('/intercompany'), body);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('FIN_IC_COUNTERPARTY_FORBIDDEN');

    const res = await h.as(h.admin).post(fin('/intercompany'), body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    icId = res.body.id;
    expect(res.body.number).toMatch(/^IC-/);

    const sender = await h.as(h.admin).get(fin(`/journals/${res.body.fromEntryId}`));
    expect(sender.body.total).toBe(100);
    expect(sender.body.lines.every((l: { counterpartyWorkspaceId: string }) => l.counterpartyWorkspaceId === h.otherWorkspaceId)).toBe(true);
    const receiver = await h.as(h.admin).get(fin(`/journals/${res.body.toEntryId}`, h.otherWorkspaceId));
    expect(receiver.body.txnCurrency).toBe(base);
    expect(receiver.body.total).toBe(50);

    const list = await h.as(h.admin).get(fin('/intercompany?direction=incoming', h.otherWorkspaceId));
    expect(list.body.items.some((i: { id: string }) => i.id === icId)).toBe(true);
    const position = list.body.balances.find((b: { counterpartyId: string }) => b.counterpartyId === h.workspaceId);
    expect(position.payable).toBe(50);
  });

  it('eliminates intercompany lines and translates subsidiaries into the parent currency', async () => {
    const pl = await h.as(h.admin).get(fin('/consolidation?statement=pl&from=2026-05-01&to=2026-05-31'));
    expect(pl.status, JSON.stringify(pl.body)).toBe(200);
    expect(pl.body.entities.map((e: { workspaceId: string }) => e.workspaceId).sort()).toEqual([h.workspaceId, h.otherWorkspaceId].sort());
    const rev = pl.body.rows.find((r: { accountType: string; entities: Record<string, number> }) => r.accountType === 'revenue' && r.entities[h.workspaceId] === 100);
    expect(rev.eliminations).toBe(-100);
    expect(rev.consolidated).toBe(0);
    const exp = pl.body.rows.find((r: { accountType: string; entities: Record<string, number> }) => r.accountType === 'expense' && r.entities[h.otherWorkspaceId] === 100);
    expect(exp.consolidated).toBe(0);
    expect(pl.body.summary.netIncome).toBe(0);
    expect(pl.body.summary.eliminationDifference).toBe(0);

    const tb = await h.as(h.admin).get(fin('/consolidation?statement=tb&asOf=2026-12-31'));
    expect(tb.body.summary.difference).toBe(0);
    const bs = await h.as(h.admin).get(fin('/consolidation?statement=bs&asOf=2026-12-31'));
    expect(bs.status).toBe(200);
    expect(typeof bs.body.summary.translationAdjustment).toBe('number');

    const limited = await h.as(accountant).get(fin('/consolidation?statement=pl&from=2026-05-01&to=2026-05-31'));
    expect(limited.status).toBe(200);
    expect(limited.body.excluded).toEqual([expect.objectContaining({ workspaceId: h.otherWorkspaceId, reason: 'no_access' })]);
  });

  it('reverses both halves together', async () => {
    expect((await h.as(h.admin).post(fin(`/intercompany/${icId}/reverse`), { reason: 'x' })).status).toBe(422);
    const res = await h.as(h.admin).post(fin(`/intercompany/${icId}/reverse`), { reason: 'Billed twice', entryDate: '2026-05-20' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const again = await h.as(h.admin).post(fin(`/intercompany/${icId}/reverse`), { reason: 'Billed twice' });
    expect(again.status).toBe(422);
    const list = await h.as(h.admin).get(fin('/intercompany?direction=incoming', h.otherWorkspaceId));
    const position = list.body.balances.find((b: { counterpartyId: string }) => b.counterpartyId === h.workspaceId);
    expect(position.payable).toBe(0);
  });
});
