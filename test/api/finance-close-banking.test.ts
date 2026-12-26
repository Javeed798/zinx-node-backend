import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;
let revenue: string;
let expense: string;
let fees: string;

const fin = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/finance${rest}`;

let codeCounter = 0;
async function account(accountType: string, workspaceId = h.workspaceId) {
  const res = await h.as(h.admin).post(fin('/accounts', workspaceId), { code: `CB-${++codeCounter}`, name: `E2E ${accountType} ${codeCounter}`, accountType });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function post(entryDate: string, debit: string, credit: string, amount: number, extra: Record<string, unknown> = {}) {
  const res = await h.as(accountant).post(fin('/journals'), {
    entryDate,
    memo: `E2E ${entryDate}`,
    post: true,
    lines: [{ accountId: debit, debit: amount, ...extra }, { accountId: credit, credit: amount, ...extra }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [ws]);
  }
  accountant = await h.seedUser({ label: 'fin-close', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  expect((await h.as(h.admin).patch(fin('/settings'), { fiscalYearStartMonth: 1 })).status).toBe(200);
  revenue = await account('revenue');
  expense = await account('expense');
  fees = await account('expense');
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps close, banking and recurring away from employees', async () => {
    for (const path of ['/periods', '/bank-accounts', '/recurring', '/segments/manage', '/reports/cash-flow']) {
      expect((await h.as(h.member).get(fin(path))).status, path).toBe(403);
      const ok = await h.as(accountant).get(fin(path));
      expect(ok.status, `${path} ${JSON.stringify(ok.body)}`).toBe(200);
    }
  });
});

describe('segments', () => {
  it('tags lines with classes and departments, refuses other tenants’ values, and reports by segment', async () => {
    const own = await h.as(accountant).post(fin('/classes'), { code: `RETAIL-${Date.now() % 1e5}`, name: 'Retail' });
    expect(own.status).toBe(201);
    const foreign = await h.as(h.admin).post(fin('/classes', h.otherWorkspaceId), { code: 'FOREIGN', name: 'Other tenant' });
    expect(foreign.status).toBe(201);

    const bad = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2026-06-10',
      lines: [{ accountId: expense, debit: 10, classId: foreign.body.id }, { accountId: revenue, credit: 10 }],
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('FIN_UNKNOWN_SEGMENT');

    const dept = (await h.db.query<{ id: string }>(`SELECT id FROM cfg_options WHERE kind = 'department' AND organization_id IS NULL AND deleted_at IS NULL LIMIT 1`)).rows[0]?.id;
    const tagged = await post('2026-06-10', expense, revenue, 40, { classId: own.body.id, ...(dept ? { departmentId: dept } : {}) });
    await post('2026-06-11', expense, revenue, 7);

    const entry = await h.as(accountant).get(fin(`/journals/${tagged}`));
    expect(entry.body.lines[0].classId).toBe(own.body.id);
    expect(entry.body.lines[0].className).toBe('Retail');

    const filtered = await h.as(accountant).get(fin(`/reports/profit-and-loss?from=2026-06-01&to=2026-06-30&classId=${own.body.id}`));
    expect(filtered.status).toBe(200);
    expect(filtered.body.expenses.total).toBe(40);

    const bySegment = await h.as(accountant).get(fin('/reports/profit-and-loss/segments?from=2026-06-01&to=2026-06-30&segment=class'));
    expect(bySegment.status).toBe(200);
    const col = bySegment.body.columns.findIndex((c: { key: string }) => c.key === own.body.id);
    expect(col).toBeGreaterThanOrEqual(0);
    expect(bySegment.body.totals[col].expenses).toBe(40);
    expect(bySegment.body.columns.some((c: { key: string }) => c.key === 'none')).toBe(true);
  });

  it('compares a period with the prior year', async () => {
    await post('2025-06-15', expense, revenue, 30);
    const res = await h.as(accountant).get(fin('/reports/profit-and-loss?from=2026-06-01&to=2026-06-30&compare=prior_year'));
    expect(res.status).toBe(200);
    expect(res.body.comparison.from).toBe('2025-06-01');
    const line = res.body.expenses.lines.find((l: { id: string }) => l.id === expense);
    expect(line.amount).toBe(47);
    expect(line.prior).toBe(30);
    expect(line.change).toBe(17);
  });
});

describe('recurring journals', () => {
  it('refuses an unbalanced template', async () => {
    const res = await h.as(accountant).post(fin('/recurring'), {
      name: 'Broken', frequency: 'monthly', startDate: '2024-01-31',
      lines: [{ accountId: expense, debit: 10 }, { accountId: revenue, credit: 9 }],
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('FIN_UNBALANCED');
  });

  it('generates each occurrence once, clamps month ends, and stops after the last one', async () => {
    const created = await h.as(accountant).post(fin('/recurring'), {
      name: 'E2E rent', frequency: 'monthly', startDate: '2024-01-31', occurrences: 3, autoPost: true,
      lines: [{ accountId: expense, debit: 1000 }, { accountId: revenue, credit: 1000 }],
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    const run = await h.as(accountant).post(fin(`/recurring/${id}/run`));
    expect(run.status).toBe(201);
    expect(run.body.created.map((c: { runDate: string }) => c.runDate)).toEqual(['2024-01-31', '2024-02-29', '2024-03-31']);

    const again = await h.as(accountant).post(fin(`/recurring/${id}/run`));
    expect(again.status).toBe(422);
    expect(again.body.code).toBe('FIN_RECURRING_INACTIVE');

    const detail = await h.as(accountant).get(fin(`/recurring/${id}`));
    expect(detail.body.isActive).toBe(false);
    expect(detail.body.runs).toHaveLength(3);
    const entries = await h.db.query(`SELECT count(*)::int AS n FROM fin_journal_entries WHERE workspace_id = $1 AND source_type = 'fin_recurring' AND source_ref = 'E2E rent'`, [h.workspaceId]);
    expect(entries.rows[0].n).toBe(3);

    // Recurring entries are user-owned, so they can be reversed from the ledger.
    const first = detail.body.runs.find((r: { runDate: string }) => r.runDate === '2024-01-31');
    expect((await h.as(accountant).post(fin(`/journals/${first.entryId}/reverse`), { entryDate: '2024-04-01' })).status).toBe(201);
  });
});

describe('bank reconciliation', () => {
  let bankId: string;
  let glBank: string;
  let firstStatement: string;

  it('links a bank account to a new ledger account and refuses non-bank accounts', async () => {
    const bad = await h.as(accountant).post(fin('/bank-accounts'), { accountId: revenue, name: 'Wrong' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('FIN_NOT_BANK_ACCOUNT');
    const res = await h.as(accountant).post(fin('/bank-accounts'), { newAccount: { code: `CB-BANK-${Date.now() % 1e5}`, name: 'E2E Operating bank' }, name: 'Operating', bankName: 'E2E Bank', accountMask: '4242' });
    expect(res.status).toBe(201);
    bankId = res.body.id;
    glBank = res.body.accountId;
    const dup = await h.as(accountant).post(fin('/bank-accounts'), { accountId: glBank, name: 'Again' });
    expect(dup.status).toBe(409);
  });

  it('refuses a statement whose lines do not add up', async () => {
    const res = await h.as(accountant).post(fin(`/bank-accounts/${bankId}/statements`), {
      statementDate: '2026-03-31', openingBalance: 0, closingBalance: 100,
      lines: [{ txnDate: '2026-03-02', description: 'Deposit', amount: 90 }],
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('FIN_STATEMENT_UNBALANCED');
  });

  it('auto-matches, books fees by rule, and reconciles only at zero difference', async () => {
    await post('2026-03-02', glBank, revenue, 500);
    await post('2026-03-05', expense, glBank, 120);
    const imported = await h.as(accountant).post(fin(`/bank-accounts/${bankId}/statements`), {
      statementDate: '2026-03-31', openingBalance: 0, closingBalance: 365, fileName: 'march.csv',
      lines: [
        { txnDate: '2026-03-03', description: 'Customer deposit', amount: 500 },
        { txnDate: '2026-03-06', description: 'Cheque 1001', amount: -120 },
        { txnDate: '2026-03-31', description: 'Monthly account fee', amount: -15 },
      ],
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    expect(imported.body.autoMatched).toBe(2);
    firstStatement = imported.body.id;

    let view = await h.as(accountant).get(fin(`/bank-statements/${firstStatement}`));
    expect(view.body.summary.unmatched).toBe(1);
    expect(view.body.summary.difference).toBe(-15);
    expect(view.body.canReconcile).toBe(false);
    const early = await h.as(accountant).post(fin(`/bank-statements/${firstStatement}/reconcile`));
    expect(early.status).toBe(422);
    expect(early.body.code).toBe('FIN_RECONCILE_UNMATCHED');

    expect((await h.as(accountant).post(fin('/bank-rules'), { name: 'Bank fees', matchText: 'account fee', direction: 'out', accountId: fees })).status).toBe(201);
    view = await h.as(accountant).get(fin(`/bank-statements/${firstStatement}`));
    expect(view.body.lines.find((l: { status: string }) => l.status === 'unmatched').suggestedRule.accountId).toBe(fees);
    const applied = await h.as(accountant).post(fin(`/bank-statements/${firstStatement}/apply-rules`));
    expect(applied.body.booked).toBe(1);

    view = await h.as(accountant).get(fin(`/bank-statements/${firstStatement}`));
    expect(view.body.summary.difference).toBe(0);
    expect(view.body.summary.bookBalance).toBe(365);
    expect(view.body.canReconcile).toBe(true);
    expect((await h.as(accountant).post(fin(`/bank-statements/${firstStatement}/reconcile`))).status).toBe(200);

    const matched = view.body.lines.find((l: { status: string; amount: number }) => l.amount === -120);
    const locked = await h.as(accountant).post(fin(`/bank-lines/${matched.id}/unmatch`));
    expect(locked.status).toBe(422);
    expect(locked.body.code).toBe('FIN_STATEMENT_RECONCILED');
  });

  it('keeps statements continuous and clears each journal line only once', async () => {
    const gap = await h.as(accountant).post(fin(`/bank-accounts/${bankId}/statements`), {
      statementDate: '2026-04-30', openingBalance: 999, closingBalance: 1199,
      lines: [{ txnDate: '2026-04-10', description: 'Wire in', amount: 200 }],
    });
    expect(gap.status).toBe(422);
    expect(gap.body.code).toBe('FIN_STATEMENT_GAP');

    const res = await h.as(accountant).post(fin(`/bank-accounts/${bankId}/statements`), {
      statementDate: '2026-04-30', openingBalance: 365, closingBalance: 565,
      lines: [{ txnDate: '2026-04-10', description: 'Wire in', reference: 'W-77', amount: 200 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.autoMatched).toBe(0);
    const view = await h.as(accountant).get(fin(`/bank-statements/${res.body.id}`));
    const line = view.body.lines[0];

    const first = await h.as(accountant).get(fin(`/bank-statements/${firstStatement}`));
    const cleared = first.body.lines.find((l: { amount: number }) => l.amount === 500).matches[0].journalLineId;
    const twice = await h.as(accountant).post(fin(`/bank-lines/${line.id}/match`), { journalLineIds: [cleared] });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('FIN_ALREADY_CLEARED');

    const candidates = await h.as(accountant).get(fin(`/bank-statements/${res.body.id}/candidates?lineId=${line.id}`));
    expect(candidates.status).toBe(200);
    expect(candidates.body.items.some((c: { id: string }) => c.id === cleared)).toBe(false);

    const booked = await h.as(accountant).post(fin(`/bank-lines/${line.id}/entry`), { accountId: revenue, memo: 'Wire from customer' });
    expect(booked.status).toBe(201);
    expect((await h.as(accountant).post(fin(`/bank-statements/${res.body.id}/reconcile`))).status).toBe(200);

    const order = await h.as(h.admin).post(fin(`/bank-statements/${firstStatement}/unreconcile`));
    expect(order.status).toBe(422);
    expect(order.body.code).toBe('FIN_UNRECONCILE_ORDER');
  });

  it('hides statements from other workspaces', async () => {
    expect((await h.as(h.admin).get(fin(`/bank-statements/${firstStatement}`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('produces a cash flow statement that ties to the change in cash', async () => {
    const res = await h.as(accountant).get(fin('/reports/cash-flow?from=2026-03-01&to=2026-04-30'));
    expect(res.status).toBe(200);
    expect(res.body.reconciles).toBe(true);
    expect(res.body.netChange).toBe(565);
    expect(res.body.closingCash - res.body.openingCash).toBe(565);
  });

  it('breaks profit and loss into monthly columns', async () => {
    const res = await h.as(accountant).get(fin('/reports/profit-and-loss/periods?from=2026-03-01&to=2026-06-30&interval=month'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.columns).toHaveLength(4);
    expect(res.body.totals[0].netIncome).toBe(365);
    expect(res.body.totals[1].netIncome).toBe(200);
  });
});

describe('period close', () => {
  it('builds twelve periods for the fiscal year', async () => {
    const res = await h.as(accountant).get(fin('/periods?fiscalYear=2025'));
    expect(res.status).toBe(200);
    expect(res.body.periods).toHaveLength(12);
    expect(res.body.periods[0].periodStart).toBe('2025-01-01');
    expect(res.body.periods[1].periodEnd).toBe('2025-02-28');
  });

  it('closes in order, only when drafts and tasks are done, and then locks the books', async () => {
    const list = await h.as(accountant).get(fin('/periods?fiscalYear=2025'));
    const jan = list.body.periods[0].id as string;
    const feb = list.body.periods[1].id as string;

    const draft = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2025-01-10', lines: [{ accountId: expense, debit: 5 }, { accountId: revenue, credit: 5 }],
    });
    expect(draft.status).toBe(201);
    const blocked = await h.as(accountant).post(fin(`/periods/${jan}/close`), { acknowledgeWarnings: true });
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('FIN_CLOSE_BLOCKED');
    expect(blocked.body.details.blockers).toContain('drafts');

    const outOfOrder = await h.as(accountant).post(fin(`/periods/${feb}/close`), { acknowledgeWarnings: true });
    expect(outOfOrder.status).toBe(422);
    expect(outOfOrder.body.details.blockers).toContain('prior_periods');

    expect((await h.as(accountant).delete(fin(`/journals/${draft.body.id}`))).status).toBe(200);
    const task = await h.as(accountant).post(fin(`/periods/${jan}/tasks`), { title: 'Review accruals' });
    expect(task.status).toBe(201);
    const pending = await h.as(accountant).post(fin(`/periods/${jan}/close`), { acknowledgeWarnings: true });
    expect(pending.body.details.blockers).toEqual(['tasks']);
    expect((await h.as(accountant).patch(fin(`/close-tasks/${task.body.id}`), { done: true })).status).toBe(200);

    const detail = await h.as(accountant).get(fin(`/periods/${jan}`));
    expect(detail.body.canClose).toBe(true);
    const closed = await h.as(accountant).post(fin(`/periods/${jan}/close`), { acknowledgeWarnings: true, notes: 'January signed off' });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.lockDate).toBe('2025-01-31');

    const late = await h.as(accountant).post(fin('/journals'), {
      entryDate: '2025-01-15', post: true, lines: [{ accountId: expense, debit: 5 }, { accountId: revenue, credit: 5 }],
    });
    expect(late.status).toBe(422);
    expect(late.body.code).toBe('FIN_PERIOD_LOCKED');

    const sneaky = await h.as(h.admin).patch(fin('/settings'), { lockDate: null });
    expect(sneaky.status).toBe(422);
    expect(sneaky.body.code).toBe('FIN_LOCK_BEHIND_CLOSE');
    const tasksLocked = await h.as(accountant).patch(fin(`/close-tasks/${task.body.id}`), { done: false });
    expect(tasksLocked.status).toBe(422);

    expect((await h.as(accountant).post(fin(`/periods/${feb}/close`), { acknowledgeWarnings: true })).status).toBe(200);

    const wrongOrder = await h.as(h.admin).post(fin(`/periods/${jan}/reopen`), { reason: 'Fix accrual' });
    expect(wrongOrder.status).toBe(422);
    expect(wrongOrder.body.code).toBe('FIN_REOPEN_ORDER');
    expect((await h.as(accountant).post(fin(`/periods/${feb}/reopen`), { reason: 'Fix accrual' })).status).toBe(403);
    expect((await h.as(h.admin).post(fin(`/periods/${feb}/reopen`), { reason: 'Fix accrual' })).status).toBe(200);
    expect((await h.as(accountant).get(fin('/settings'))).body.lockDate).toBe('2025-01-31');

    const audit = await h.db.query(`SELECT action FROM scm_audit_log WHERE workspace_id = $1 AND entity = 'fin_period' ORDER BY created_at`, [h.workspaceId]);
    expect(audit.rows.map((r) => r.action)).toEqual(['closed', 'closed', 'reopened']);
  });

  it('refuses to move the fiscal year once a period is closed', async () => {
    const res = await h.as(h.admin).patch(fin('/settings'), { fiscalYearStartMonth: 4 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('FIN_FISCAL_YEAR_LOCKED');
  });
});
