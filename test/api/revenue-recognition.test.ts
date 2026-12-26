import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { daysInclusive, splitSchedule } from '../../src/finance/revenue.js';
import { addMonthsIso, prorationOf } from '../../src/sales/services/subscriptions.service.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;
let seller: TestUser;
let companyId: string;

const sls = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/sales${rest}`;
const fin = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/finance${rest}`;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const round = (n: number) => Math.round(n * 100) / 100;
const SEATS = { description: 'E2E rev seats', quantity: 10, unitPrice: 30, taxRate: 10 };

async function billedSubscription(startDate: string) {
  const sub = await h.as(h.admin).post(sls('/subscriptions'), { companyId, name: 'E2E rev plan', lines: [SEATS], activate: true, startDate });
  expect(sub.status).toBe(201);
  const run = await h.as(h.admin).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.body.id] });
  expect(run.status).toBe(200);
  return { sub: sub.body, invoices: run.body.invoices as { id: string; periodStart: string }[] };
}

async function schedulesOf(subscriptionId: string) {
  const res = await h.as(accountant).get(fin(`/revenue/schedules?status=all&subscriptionId=${subscriptionId}`));
  expect(res.status).toBe(200);
  return res.body.items as { id: string; sourceKind: string; amount: number; startDate: string; endDate: string; status: string; invoiceId: string | null }[];
}

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  accountant = await h.seedUser({ label: 'rev-acct', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'rev-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Revenue Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('schedule maths', () => {
  it('spreads by days or evenly and always sums to the amount', () => {
    expect(splitSchedule(310, '2026-01-15', '2026-02-14', 'daily').map((l) => l.amount)).toEqual([170, 140]);
    expect(splitSchedule(310, '2026-01-15', '2026-02-14', 'monthly').map((l) => l.amount)).toEqual([155, 155]);
    const thirds = splitSchedule(100, '2026-01-01', '2026-03-31', 'monthly');
    expect(thirds.map((l) => l.amount)).toEqual([33.33, 33.33, 33.34]);
    expect(thirds[2]).toMatchObject({ periodStart: '2026-03-01', periodEnd: '2026-03-31' });
    expect(splitSchedule(-90, '2026-02-01', '2026-02-28', 'daily')).toEqual([{ periodStart: '2026-02-01', periodEnd: '2026-02-28', amount: -90 }]);
    expect(() => splitSchedule(10, '2026-02-02', '2026-02-01', 'daily')).toThrow();
  });

  it('prorates the difference per tax rate for the days left', () => {
    const line = { itemId: null, description: 'x', quantity: 10, unitPrice: 30, discountPct: 0, taxRate: 10 };
    const period = { invoiceId: 'i', periodStart: '2026-01-01', periodEnd: '2026-01-30' };
    const up = prorationOf([line], [{ ...line, quantity: 20 }], period, '2026-01-16');
    expect(up).toMatchObject({ days: 15, periodDays: 30, factor: 0.5, charge: { net: 150, tax: 15, total: 165 }, credit: { total: 0 } });
    const swap = prorationOf([line], [{ ...line, taxRate: 0 }], period, '2026-01-16');
    expect(swap.charges).toEqual([{ taxRate: 0, net: 150, tax: 0 }]);
    expect(swap.credits).toEqual([{ taxRate: 10, net: 150, tax: 15 }]);
  });
});

describe('revenue recognition', () => {
  it('keeps finance pages away from sales reps', async () => {
    expect((await h.as(seller).get(fin('/revenue/summary'))).status).toBe(403);
    expect((await h.as(seller).post(fin('/revenue/run'), {})).status).toBe(403);
  });

  it('defers every billed period and releases each month once it ends', async () => {
    const start = addMonthsIso(today(), -2);
    const { sub, invoices } = await billedSubscription(start);
    expect(invoices).toHaveLength(3);
    const schedules = await schedulesOf(sub.id);
    expect(schedules).toHaveLength(3);
    expect(schedules.every((s) => s.amount === 300 && s.sourceKind === 'invoice')).toBe(true);
    expect(schedules.map((s) => s.startDate).sort()).toEqual(invoices.map((i) => i.periodStart).sort());

    expect((await h.as(accountant).post(fin('/revenue/run'), { asOf: addDays(today(), 1) })).status).toBe(422);
    const run = await h.as(accountant).post(fin('/revenue/run'), {});
    expect(run.status).toBe(200);
    expect(run.body.deferred).toBeGreaterThanOrEqual(3);
    const again = await h.as(accountant).post(fin('/revenue/run'), {});
    expect(again.body).toMatchObject({ deferred: 0, recognized: 0 });

    const { rows: [lines] } = await h.db.query<{ recognized: number; open: number; late: number }>(
      `SELECT coalesce(sum(l.amount) FILTER (WHERE l.recognized_on IS NOT NULL), 0)::float AS recognized,
              coalesce(sum(l.amount) FILTER (WHERE l.recognized_on IS NULL), 0)::float AS open,
              count(*) FILTER (WHERE l.recognized_on IS NULL AND l.period_end <= current_date)::int AS late
         FROM fin_rev_schedule_lines l JOIN fin_rev_schedules s ON s.id = l.schedule_id WHERE s.subscription_id = $1`,
      [sub.id],
    );
    expect(round(lines!.recognized + lines!.open)).toBe(900);
    expect(lines!.recognized).toBeGreaterThan(0);
    expect(lines!.late).toBe(0);

    const summary = await h.as(accountant).get(fin('/revenue/summary'));
    expect(summary.status).toBe(200);
    expect(summary.body.ledgerBalance).toBe(summary.body.deferredBalance);
    expect(summary.body.waterfall).toHaveLength(12);
    expect(summary.body.history).toHaveLength(6);

    const detail = await h.as(accountant).get(fin(`/revenue/schedules/${schedules[0]!.id}`));
    expect(detail.status).toBe(200);
    expect(detail.body.deferralEntry?.number).toMatch(/^JE/);
    const { rows: unbalanced } = await h.db.query(
      `SELECT j.id FROM fin_journal_entries j JOIN fin_journal_lines l ON l.entry_id = j.id
        WHERE j.workspace_id = $1 AND j.source_type IN ('fin_rev_deferral','fin_rev_recognition')
        GROUP BY j.id HAVING sum(l.debit) <> sum(l.credit)`,
      [h.workspaceId],
    );
    expect(unbalanced).toHaveLength(0);

    const conflict = await h.as(accountant).post(fin('/revenue/schedules'), { invoiceId: invoices[0]!.id, startDate: today(), endDate: addDays(today(), 30) });
    expect(conflict.status).toBe(409);
  });

  it('charges an upgrade and credits a downgrade for the rest of the period', async () => {
    const { sub, invoices } = await billedSubscription(addDays(today(), -10));
    expect(invoices).toHaveLength(1);
    const periodEnd = addDays(addMonthsIso(invoices[0]!.periodStart, 1), -1);
    const factor = daysInclusive(today(), periodEnd) / daysInclusive(invoices[0]!.periodStart, periodEnd);
    const upNet = round(300 * factor);

    const upgrade = { lines: [{ ...SEATS, quantity: 20 }], note: 'E2E +10 seats' };
    const preview = await h.as(h.admin).post(sls(`/subscriptions/${sub.id}/lines/preview`), upgrade);
    expect(preview.status).toBe(200);
    expect(preview.body.proration).toMatchObject({ from: today(), to: periodEnd, charge: { net: upNet, total: round(upNet * 1.1) }, credit: { total: 0 } });

    const amended = await h.as(h.admin).put(sls(`/subscriptions/${sub.id}/lines`), upgrade);
    expect(amended.status).toBe(200);
    const prorated = amended.body.invoices.find((i: { kind: string }) => i.kind === 'proration');
    expect(prorated.amount).toBe(round(upNet * 1.1));
    expect(prorated.periodStart).toBe(today());
    let schedules = await schedulesOf(sub.id);
    expect(schedules.find((s) => s.invoiceId === prorated.id)).toMatchObject({ amount: upNet, startDate: today(), endDate: periodEnd });

    const noProrate = await h.as(h.admin).post(sls(`/subscriptions/${sub.id}/lines/preview`), { ...upgrade, prorate: false });
    expect(noProrate.body.proration).toBeNull();

    const downgrade = await h.as(h.admin).put(sls(`/subscriptions/${sub.id}/lines`), { lines: [{ ...SEATS, quantity: 5 }] });
    expect(downgrade.status).toBe(200);
    const downNet = round(450 * factor);
    expect(downgrade.body.creditNotes).toHaveLength(1);
    expect(downgrade.body.creditNotes[0].total).toBe(round(downNet * 1.1));
    expect(downgrade.body.creditNotes[0].amountApplied).toBeGreaterThan(0);
    schedules = await schedulesOf(sub.id);
    expect(schedules.find((s) => s.sourceKind === 'credit_note')).toMatchObject({ amount: -downNet, startDate: today(), endDate: periodEnd });
    const event = downgrade.body.events.find((e: { kind: string }) => e.kind === 'amended');
    expect(event.data.proration.credited).toBe(round(downNet * 1.1));
  });

  it('credits unused days on an immediate cancellation when asked', async () => {
    const { sub, invoices } = await billedSubscription(addDays(today(), -5));
    const periodEnd = addDays(addMonthsIso(invoices[0]!.periodStart, 1), -1);
    const net = round(300 * (daysInclusive(addDays(today(), 1), periodEnd) / daysInclusive(invoices[0]!.periodStart, periodEnd)));
    const ended = await h.as(h.admin).post(sls(`/subscriptions/${sub.id}/cancel`), { when: 'now', reason: 'E2E leaving', creditUnused: true });
    expect(ended.status).toBe(200);
    expect(ended.body.status).toBe('cancelled');
    expect(ended.body.creditNotes[0].total).toBe(round(net * 1.1));
  });

  it('defers an invoice by hand and unwinds schedules when the invoice is voided', async () => {
    const { sub, invoices } = await billedSubscription(today());
    await h.as(accountant).post(fin('/revenue/run'), {});
    const [schedule] = await schedulesOf(sub.id);
    expect(schedule!.status).toBe('active');
    await h.db.query(`UPDATE crm_invoices SET status = 'void' WHERE id = $1`, [invoices[0]!.id]);
    const run = await h.as(accountant).post(fin('/revenue/run'), {});
    expect(run.body.cancelled).toBeGreaterThanOrEqual(1);
    const voided = await h.as(accountant).get(fin(`/revenue/schedules/${schedule!.id}`));
    expect(voided.body.status).toBe('cancelled');
    const { rows } = await h.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin_journal_entries WHERE source_type = 'reversal' AND source_id = (SELECT deferral_entry_id FROM fin_rev_schedules WHERE id = $1)`,
      [schedule!.id],
    );
    expect(rows[0]!.n).toBe(1);

    // the voided invoice is free again; put a plain invoice on a 12-month schedule
    const id = (await h.db.query<{ id: string }>(
      `INSERT INTO crm_invoices (id, workspace_id, company_id, invoice_number, amount, subtotal, tax_total, currency, status, issued_on)
       VALUES (gen_random_uuid(), $1, $2, 'E2E-REV-' || floor(random() * 1e9)::text, 1320, 1200, 120, 'USD', 'sent', current_date) RETURNING id`,
      [h.workspaceId, companyId],
    )).rows[0]!.id;
    const eligible = await h.as(accountant).get(fin('/revenue/invoices'));
    expect(eligible.body.some((i: { id: string }) => i.id === id)).toBe(true);
    const preview = await h.as(accountant).post(fin('/revenue/schedules/preview'), { amount: 1200, startDate: '2027-01-01', endDate: '2027-12-31', method: 'monthly' });
    expect(preview.body.lines).toHaveLength(12);
    expect(preview.body.lines.every((l: { amount: number }) => l.amount === 100)).toBe(true);
    const created = await h.as(accountant).post(fin('/revenue/schedules'), { invoiceId: id, startDate: '2027-01-01', endDate: '2027-12-31', method: 'monthly' });
    expect(created.status).toBe(201);
    expect(created.body.amount).toBe(1200);
    expect(created.body.lines).toHaveLength(12);
    const cancelled = await h.as(accountant).post(fin(`/revenue/schedules/${created.body.id}/cancel`), { reason: 'E2E recognize upfront' });
    expect(cancelled.body.status).toBe('cancelled');
  });
});
