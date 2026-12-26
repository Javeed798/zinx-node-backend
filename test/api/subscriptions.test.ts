import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addMonthsIso, mrrOf } from '../../src/sales/services/subscriptions.service.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let manager: TestUser;
let seller: TestUser;
let companyId: string;

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;
const today = () => new Date().toISOString().slice(0, 10);
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const SEATS = [{ description: 'E2E seats', quantity: 10, unitPrice: 30, taxRate: 10 }];

async function subscription(who: TestUser, extra: Record<string, unknown> = {}) {
  const res = await h.as(who).post(sls('/subscriptions'), { companyId, name: 'E2E plan', lines: SEATS, activate: true, ...extra });
  expect(res.status).toBe(201);
  return res.body;
}

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  manager = await h.seedUser({ label: 'sub-mgr', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'sub-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Subscriber Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('subscription maths', () => {
  it('clamps month ends and normalises MRR', () => {
    expect(addMonthsIso('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsIso('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonthsIso('2026-11-15', 3)).toBe('2027-02-15');
    const lines = [{ itemId: null, description: 'x', quantity: 3, unitPrice: 100, discountPct: 0, taxRate: 20 }];
    expect(mrrOf(lines, 'month')).toBe(300);
    expect(mrrOf(lines, 'quarter')).toBe(100);
    expect(mrrOf(lines, 'year')).toBe(25);
  });
});

describe('subscriptions', () => {
  it('creates, activates and reports MRR', async () => {
    const draft = await subscription(seller, { activate: false, billingInterval: 'quarter' });
    expect(draft.status).toBe('draft');
    expect(draft.number).toMatch(/^SUB/);
    expect(draft.mrr).toBe(100);
    expect(draft.perCycle.total).toBe(330);
    expect(draft.schedule.length).toBeGreaterThan(0);
    const live = await h.as(seller).post(sls(`/subscriptions/${draft.id}/activate`), {});
    expect(live.status).toBe(200);
    expect(live.body.status).toBe('active');

    const metrics = await h.as(manager).get(sls('/subscriptions/metrics'));
    expect(metrics.status).toBe(200);
    expect(metrics.body.mrr).toBeGreaterThanOrEqual(100);
    expect(metrics.body.arr).toBe(Math.round(metrics.body.mrr * 12 * 100) / 100);
    expect(metrics.body.movements).toHaveLength(12);
    expect(metrics.body.thisMonth.new).toBeGreaterThanOrEqual(100);

    expect((await h.as(seller).delete(sls(`/subscriptions/${live.body.id}`))).status).toBe(409);
  });

  it('bills every period owed exactly once', async () => {
    const sub = await subscription(manager, { startDate: addMonthsIso(today(), -2), termMonths: 12 });
    const preview = await h.as(manager).get(sls('/subscriptions/billing/preview'));
    expect(preview.status).toBe(200);
    expect(preview.body.items.find((i: { id: string }) => i.id === sub.id).periods).toBe(3);

    expect((await h.as(seller).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.id] })).status).toBe(403);
    const run = await h.as(manager).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.id] });
    expect(run.status).toBe(200);
    expect(run.body.invoices).toHaveLength(3);
    expect(run.body.total).toBe(990);
    const rerun = await h.as(manager).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.id] });
    expect(rerun.body.invoices).toHaveLength(0);

    const detail = await h.as(manager).get(sls(`/subscriptions/${sub.id}`));
    expect(detail.body.invoices).toHaveLength(3);
    expect(detail.body.nextBillDate).toBe(addMonthsIso(sub.startDate, 3));
    const { rows } = await h.db.query<{ status: string }>(`SELECT DISTINCT v.status FROM sls_subscription_invoices si JOIN crm_invoices v ON v.id = si.invoice_id WHERE si.subscription_id = $1`, [sub.id]);
    expect(rows.map((r) => r.status)).toEqual(['sent']);
    expect((await h.as(manager).post(sls('/subscriptions/billing/run'), { asOf: addMonthsIso(today(), 3) })).status).toBe(422);
  });

  it('pauses, resumes and records MRR movements on amendment', async () => {
    const sub = await subscription(manager);
    expect((await h.as(seller).post(sls(`/subscriptions/${sub.id}/pause`), {})).status).toBe(403);
    expect((await h.as(manager).post(sls(`/subscriptions/${sub.id}/pause`), {})).body.status).toBe('paused');
    expect((await h.as(manager).post(sls(`/subscriptions/${sub.id}/resume`), {})).body.status).toBe('active');

    const amended = await h.as(manager).put(sls(`/subscriptions/${sub.id}/lines`), { lines: [{ ...SEATS[0], quantity: 20 }], note: 'E2E +10 seats' });
    expect(amended.status).toBe(200);
    expect(amended.body.mrr).toBe(600);
    const event = amended.body.events.find((e: { kind: string }) => e.kind === 'amended');
    expect(event.mrrBefore).toBe(300);
    expect(event.mrrAfter).toBe(600);
  });

  it('cancels at period end, can be kept, or ends now', async () => {
    const sub = await subscription(manager, { termMonths: 12 });
    expect((await h.as(manager).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.id] })).body.invoices).toHaveLength(1);
    expect((await h.as(manager).post(sls(`/subscriptions/${sub.id}/cancel`), { when: 'period_end', reason: 'x' })).status).toBe(422);
    const scheduled = await h.as(manager).post(sls(`/subscriptions/${sub.id}/cancel`), { when: 'period_end', reason: 'E2E budget cut' });
    expect(scheduled.body.status).toBe('active');
    expect(scheduled.body.cancelAt).toBe(scheduled.body.nextBillDate);
    expect(scheduled.body.autoRenew).toBe(false);
    const kept = await h.as(manager).post(sls(`/subscriptions/${sub.id}/keep`), {});
    expect(kept.body.cancelAt).toBeNull();
    const ended = await h.as(manager).post(sls(`/subscriptions/${sub.id}/cancel`), { when: 'now', reason: 'E2E gone' });
    expect(ended.body.status).toBe('cancelled');
    expect((await h.as(manager).post(sls(`/subscriptions/${sub.id}/resume`), {})).status).toBe(409);
  });

  it('renews with the uplift', async () => {
    const sub = await subscription(manager, { termMonths: 12, renewalUpliftPct: 10 });
    const renewed = await h.as(manager).post(sls(`/subscriptions/${sub.id}/renew`), {});
    expect(renewed.status).toBe(200);
    expect(renewed.body.mrr).toBe(330);
    expect(renewed.body.termEnd).toBe(dayBefore(addMonthsIso(sub.startDate, 24)));
  });

  it('starts from an accepted quote with only the chosen lines', async () => {
    const desk = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/deal-desk${rest}`;
    const q = await h.as(manager).post(desk('/quotes'), {
      name: 'E2E recurring quote',
      companyId,
      lines: [
        { description: 'E2E core', quantity: 1, unitPrice: 200, discountPct: 10 },
        { description: 'E2E extra', quantity: 1, unitPrice: 50, optional: true },
      ],
    });
    expect(q.status).toBe(201);
    await h.as(manager).post(desk(`/quotes/${q.body.id}/send`), {});
    await h.as(manager).post(desk(`/quotes/${q.body.id}/accept`), { signerName: 'E2E Buyer' });

    const quotes = await h.as(manager).get(sls('/subscriptions/lookups/quotes'));
    expect(quotes.body.some((x: { id: string }) => x.id === q.body.id)).toBe(true);
    const sub = await h.as(manager).post(sls('/subscriptions/from-quote'), { quoteId: q.body.id, activate: true });
    expect(sub.status).toBe(201);
    expect(sub.body.lines).toHaveLength(1);
    expect(sub.body.mrr).toBe(180);
    expect(sub.body.quoteId).toBe(q.body.id);
    expect((await h.as(manager).post(sls('/subscriptions/from-quote'), { quoteId: q.body.id })).status).toBe(409);
  });
});
