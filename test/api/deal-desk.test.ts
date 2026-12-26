import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let manager: TestUser;
let seller: TestUser;
let companyId: string;

const desk = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/deal-desk${rest}`;
const pub = (rest: string) => `/api/v1/public/quotes${rest}`;

async function deal(name: string) {
  const res = await h.as(seller).post(`/api/v1/workspaces/${h.workspaceId}/crm/deals`, { name, amount: 1, companyId });
  expect(res.status).toBe(200);
  const { rows } = await h.db.query<{ id: string }>(`SELECT id FROM crm_deals WHERE workspace_id = $1 AND name = $2`, [h.workspaceId, name]);
  return rows[0]!.id;
}

const LINES = [
  { description: 'E2E licence', quantity: 10, unitPrice: 100, discountPct: 10 },
  { description: 'E2E onboarding', quantity: 1, unitPrice: 500, optional: true },
];

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  manager = await h.seedUser({ label: 'dd-mgr', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'dd-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Deal Desk Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('deal desk policy', () => {
  it('lets only approvers change the approval policy', async () => {
    expect((await h.as(seller).get(desk('/settings'))).status).toBe(200);
    expect((await h.as(seller).put(desk('/settings'), { approvalDiscountPct: 90 })).status).toBe(403);
    const saved = await h.as(manager).put(desk('/settings'), { approvalDiscountPct: 15, approvalTotal: null, defaultValidDays: 30, defaultTaxRate: 10 });
    expect(saved.status).toBe(200);
    expect(saved.body.approvalDiscountPct).toBe(15);
  });
});

describe('quote lifecycle', () => {
  it('prices lines with discounts, tax and optional add-ons', async () => {
    const dealId = await deal('E2E DD priced');
    const res = await h.as(seller).post(desk('/quotes'), { name: 'E2E priced', dealId, taxRate: 10, lines: LINES });
    expect(res.status).toBe(201);
    expect(res.body.number).toMatch(/^QT/);
    expect(res.body.subtotal).toBe(900);
    expect(res.body.discountTotal).toBe(100);
    expect(res.body.taxTotal).toBe(90);
    expect(res.body.total).toBe(990);
    expect(res.body.companyId).toBe(companyId);
    expect(res.body.lines.find((l: { optional: boolean }) => l.optional).selected).toBe(false);
    expect((await h.as(seller).post(desk('/quotes'), { name: 'E2E all optional', lines: [{ ...LINES[1] }] })).status).toBe(422);
  });

  it('routes deep discounts to an approver and blocks self-approval', async () => {
    const dealId = await deal('E2E DD approval');
    const q = await h.as(seller).post(desk('/quotes'), { name: 'E2E deep', dealId, lines: [{ description: 'E2E big', quantity: 1, unitPrice: 1000, discountPct: 40 }] });
    expect(q.status).toBe(201);
    const sent = await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    expect(sent.status).toBe(200);
    expect(sent.body.outcome).toBe('approval_requested');
    expect(sent.body.quote.approvalStatus).toBe('pending');
    expect((await h.as(seller).patch(desk(`/quotes/${q.body.id}`), { name: 'E2E sneaky' })).body.code).toBe('DD_APPROVAL_PENDING');
    expect((await h.as(seller).post(desk(`/quotes/${q.body.id}/approve`), {})).status).toBe(403);
    expect((await h.as(manager).post(desk(`/quotes/${q.body.id}/reject`), {})).status).toBe(422);
    const rejected = await h.as(manager).post(desk(`/quotes/${q.body.id}/reject`), { note: 'E2E max 30%' });
    expect(rejected.body.approvalStatus).toBe('rejected');

    await h.as(seller).patch(desk(`/quotes/${q.body.id}`), { lines: [{ description: 'E2E big', quantity: 1, unitPrice: 1000, discountPct: 30 }] });
    expect((await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {})).body.outcome).toBe('approval_requested');
    const approved = await h.as(manager).post(desk(`/quotes/${q.body.id}/approve`), { note: 'E2E ok' });
    expect(approved.status).toBe(200);
    const out = await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    expect(out.body.outcome).toBe('sent');
    expect(out.body.quote.publicPath).toMatch(/^\/quote\//);

    const list = await h.as(manager).get(desk('/quotes?view=sent'));
    expect(list.status).toBe(200);
    expect(list.body.items.some((i: { id: string }) => i.id === q.body.id)).toBe(true);
    expect(list.body.canApprove).toBe(true);
  });

  it('lets the customer pick add-ons and sign, winning the deal', async () => {
    const dealId = await deal('E2E DD signed');
    const q = await h.as(seller).post(desk('/quotes'), { name: 'E2E signable', dealId, taxRate: 10, lines: LINES });
    const sent = await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    expect(sent.body.outcome).toBe('sent');
    const token = (sent.body.quote.publicPath as string).split('/').pop()!;

    const view = await h.anon.get(pub(`/${token}`));
    expect(view.status).toBe(200);
    expect(view.body.total).toBe(990);
    expect(view.body.lines[0].productId).toBeUndefined();
    await h.anon.get(pub(`/${token}`));
    const optional = view.body.lines.find((l: { optional: boolean }) => l.optional).id;

    expect((await h.anon.post(pub(`/${token}/accept`), { name: 'E2E Buyer', email: 'buyer@e2e.test', signature: 'E2E Buyer' })).status).toBe(422);
    const accepted = await h.anon.post(pub(`/${token}/accept`), {
      name: 'E2E Buyer', email: 'buyer@e2e.test', title: 'CFO', signature: 'E2E Buyer', agree: true, optionalLineIds: [optional],
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('accepted');
    expect(accepted.body.subtotal).toBe(1400);
    expect(accepted.body.total).toBe(1540);

    const again = await h.anon.post(pub(`/${token}/decline`), { reason: 'E2E changed mind' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('DD_QUOTE_CLOSED');

    const detail = await h.as(seller).get(desk(`/quotes/${q.body.id}`));
    expect(detail.body.viewCount).toBe(2);
    expect(detail.body.signerName).toBe('E2E Buyer');
    expect(detail.body.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(['created', 'sent', 'viewed', 'accepted']));
    const { rows } = await h.db.query<{ status: string; amount: string }>(`SELECT status, amount FROM crm_deals WHERE id = $1`, [dealId]);
    expect(rows[0]!.status).toBe('won');
    expect(Number(rows[0]!.amount)).toBe(1400);
  });

  it('withdraws, revises and declines', async () => {
    const dealId = await deal('E2E DD revise');
    const q = await h.as(seller).post(desk('/quotes'), { name: 'E2E v1', dealId, lines: [LINES[0]] });
    const sent = await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    const token = (sent.body.quote.publicPath as string).split('/').pop()!;

    const withdrawn = await h.as(seller).post(desk(`/quotes/${q.body.id}/withdraw`), {});
    expect(withdrawn.body.status).toBe('draft');
    expect((await h.anon.get(pub(`/${token}`))).status).toBe(404);

    const resent = await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    const v2 = await h.as(seller).post(desk(`/quotes/${q.body.id}/revise`), {});
    expect(v2.status).toBe(201);
    expect(v2.body.version).toBe(2);
    expect(v2.body.status).toBe('draft');
    expect((await h.as(seller).get(desk(`/quotes/${q.body.id}`))).body.status).toBe('superseded');
    expect((await h.anon.get(pub(`/${(resent.body.quote.publicPath as string).split('/').pop()}`))).status).toBe(404);

    const out = await h.as(seller).post(desk(`/quotes/${v2.body.id}/send`), {});
    const declined = await h.anon.post(pub(`/${(out.body.quote.publicPath as string).split('/').pop()}/decline`), { name: 'E2E Buyer', reason: 'E2E too pricey' });
    expect(declined.status).toBe(200);
    expect(declined.body.status).toBe('rejected');
  });

  it('records a manual acceptance only for update-level users', async () => {
    const viewer = await h.seedUser({ label: 'dd-viewer', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const dealId = await deal('E2E DD manual');
    const q = await h.as(seller).post(desk('/quotes'), { name: 'E2E manual', dealId, lines: [LINES[0]] });
    await h.as(seller).post(desk(`/quotes/${q.body.id}/send`), {});
    expect((await h.as(viewer).get(desk(`/quotes/${q.body.id}`))).status).toBe(200);
    expect((await h.as(viewer).post(desk(`/quotes/${q.body.id}/accept`), { signerName: 'E2E PO' })).status).toBe(403);
    const ok = await h.as(seller).post(desk(`/quotes/${q.body.id}/accept`), { signerName: 'E2E PO', note: 'PO 123' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('accepted');
  });

  it('keeps quotes inside their workspace', async () => {
    const q = await h.as(seller).post(desk('/quotes'), { name: 'E2E scoped', companyId, lines: [LINES[0]] });
    expect([403, 404]).toContain((await h.as(h.admin).get(desk(`/quotes/${q.body.id}`, h.otherWorkspaceId))).status);
  });
});
