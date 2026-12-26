import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let manager: TestUser;
let seller: TestUser;
let warehouseId: string;

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;

async function customer(name: string) {
  const res = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function order(who: TestUser, companyId: string, extra: Record<string, unknown> = {}) {
  return h.as(who).post(sls('/orders'), {
    companyId,
    warehouseId,
    lines: [{ description: 'E2E service', quantity: 2, unitPrice: 100, taxRate: 10 }],
    confirm: true,
    ...extra,
  });
}

async function invoiced(companyId: string) {
  const o = await order(manager, companyId);
  expect(o.status).toBe(201);
  const inv = await h.as(manager).post(sls('/invoices'), { orderId: o.body.id });
  expect(inv.status).toBe(201);
  return { orderId: o.body.id as string, invoiceId: inv.body.id as string, lineId: o.body.lines[0].id as string };
}

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  manager = await h.seedUser({ label: 'sls-credit-mgr', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'sls-credit-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const warehouse = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/warehouses`, { code: 'E2E-CR', name: 'E2E Credit Warehouse' });
  expect(warehouse.status).toBe(201);
  warehouseId = warehouse.body.id ?? warehouse.body.warehouse?.id;
});

afterAll(async () => {
  await h?.close();
});

describe('customer credit', () => {
  it('blocks orders over the limit unless credit managers override', async () => {
    const companyId = await customer('E2E Credit Co');
    const terms = await h.as(manager).put(sls(`/customers/${companyId}/terms`), { creditLimit: 300, paymentTermsDays: 15 });
    expect(terms.status).toBe(200);
    expect(terms.body.creditLimit).toBe(300);

    const first = await order(manager, companyId);
    expect(first.status).toBe(201);
    expect(first.body.paymentTermsDays).toBe(15);

    const blocked = await order(seller, companyId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('SLS_CREDIT_BLOCK');

    const draft = await order(seller, companyId, { confirm: false });
    expect(draft.status).toBe(201);
    expect(draft.body.credit.blocked).toBe(true);
    expect((await h.as(seller).post(sls(`/orders/${draft.body.id}/confirm`), { overrideCredit: true })).status).toBe(403);
    const overridden = await h.as(manager).post(sls(`/orders/${draft.body.id}/confirm`), { overrideCredit: true });
    expect(overridden.status).toBe(200);
    expect(overridden.body.status).toBe('confirmed');
  });

  it('holds an account and releases it', async () => {
    const companyId = await customer('E2E Hold Co');
    expect((await h.as(manager).put(sls(`/customers/${companyId}/terms`), { creditHold: true })).status).toBe(422);
    expect((await h.as(manager).put(sls(`/customers/${companyId}/terms`), { creditHold: true, holdReason: 'E2E overdue' })).status).toBe(200);
    expect((await order(manager, companyId)).body.code).toBe('SLS_CREDIT_BLOCK');
    expect((await h.as(seller).put(sls(`/customers/${companyId}/terms`), { creditHold: false })).status).toBe(403);
    const released = await h.as(manager).put(sls(`/customers/${companyId}/terms`), { creditHold: false });
    expect(released.body.creditHold).toBe(false);
    expect((await order(manager, companyId)).status).toBe(201);
  });

  it('lists accounts with exposure', async () => {
    const res = await h.as(manager).get(sls('/customers?view=with_terms'));
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(typeof res.body.items[0].exposure).toBe('number');
  });
});

describe('price lists', () => {
  it('keeps exactly one default list', async () => {
    const first = await h.as(manager).post(sls('/price-lists'), { name: `E2E Default ${randomUUID().slice(0, 6)}`, isDefault: false });
    expect(first.status).toBe(201);
    const lists = await h.as(manager).get(sls('/price-lists'));
    expect(lists.body.items.filter((l: { isDefault: boolean }) => l.isDefault)).toHaveLength(1);
    const second = await h.as(manager).post(sls('/price-lists'), { name: `E2E Special ${randomUUID().slice(0, 6)}`, isDefault: false });
    expect(second.body.isDefault).toBe(false);
    expect((await h.as(manager).post(sls('/price-lists'), { name: second.body.name })).status).toBe(422);
    expect((await h.as(manager).put(sls(`/price-lists/${second.body.id}/items`), { items: [{ itemId: randomUUID(), unitPrice: 1 }] })).status).toBe(422);
    const defaultId = lists.body.items.find((l: { isDefault: boolean }) => l.isDefault).id;
    expect((await h.as(manager).delete(sls(`/price-lists/${defaultId}`))).status).toBe(409);
    expect((await h.as(manager).delete(sls(`/price-lists/${second.body.id}`))).status).toBe(200);
    expect((await h.as(seller).post(sls('/price-lists'), { name: 'E2E nope' })).status).toBe(403);
  });
});

describe('returns and credit notes', () => {
  it('returns invoiced goods and credits the invoice', async () => {
    const companyId = await customer('E2E Return Co');
    const { orderId, invoiceId, lineId } = await invoiced(companyId);

    expect((await h.as(manager).post(sls('/returns'), { orderId, lines: [{ orderLineId: lineId, quantity: 3 }] })).status).toBe(422);
    const ret = await h.as(manager).post(sls('/returns'), { orderId, reason: 'defective', lines: [{ orderLineId: lineId, quantity: 1 }] });
    expect(ret.status).toBe(201);
    expect(ret.body.total).toBe(110);
    expect(ret.body.lines[0].restock).toBe(false);

    expect((await h.as(manager).post(sls(`/returns/${ret.body.id}/credit`))).status).toBe(409);
    expect((await h.as(manager).post(sls(`/returns/${ret.body.id}/receive`))).body.status).toBe('received');
    const credited = await h.as(manager).post(sls(`/returns/${ret.body.id}/credit`), { apply: true });
    expect(credited.status).toBe(200);
    expect(credited.body.status).toBe('credited');
    const noteId = credited.body.creditNotes[0].id as string;

    const invoice = await h.as(manager).get(sls(`/invoices/${invoiceId}`));
    expect(invoice.body.amountPaid).toBe(110);
    expect(invoice.body.payments[0].method).toBe('credit_note');

    expect((await h.as(manager).post(sls(`/credit-notes/${noteId}/void`))).status).toBe(409);
    const payments = await h.as(manager).get(sls('/payments'));
    expect(payments.body.summary.last30).toBeGreaterThanOrEqual(0);

    const application = invoice.body.payments[0].id as string;
    expect((await h.as(manager).post(sls(`/payments/${application}/reverse`))).status).toBe(200);
    const note = await h.as(manager).get(sls(`/credit-notes/${noteId}`));
    expect(note.body.amountApplied).toBe(0);
    expect((await h.as(manager).post(sls(`/credit-notes/${noteId}/void`))).body.status).toBe('void');
    expect((await h.as(manager).get(sls(`/returns/${ret.body.id}`))).body.status).toBe('received');

    const again = await h.as(manager).post(sls('/returns'), { orderId, lines: [{ orderLineId: lineId, quantity: 1.5 }] });
    expect(again.status).toBe(422);
  });

  it('raises a credit note by hand and applies it partially', async () => {
    const companyId = await customer('E2E Goodwill Co');
    const { invoiceId } = await invoiced(companyId);
    const note = await h.as(manager).post(sls('/credit-notes'), {
      companyId,
      reason: 'E2E goodwill',
      apply: false,
      lines: [{ description: 'Goodwill', quantity: 1, unitPrice: 50, taxRate: 0 }],
    });
    expect(note.status).toBe(201);
    expect(note.body.amountApplied).toBe(0);
    expect((await h.as(manager).post(sls(`/credit-notes/${note.body.id}/apply`), { invoiceId, amount: 80 })).status).toBe(422);
    const applied = await h.as(manager).post(sls(`/credit-notes/${note.body.id}/apply`), { invoiceId, amount: 30 });
    expect(applied.status).toBe(200);
    expect(applied.body.unapplied).toBe(20);
    const account = await h.as(manager).get(sls(`/customers/${companyId}`));
    expect(account.body.unappliedCredit).toBe(20);
  });

  it('keeps returns and credit notes inside their workspace', async () => {
    const companyId = await customer('E2E Isolated Co');
    const { orderId, lineId } = await invoiced(companyId);
    const ret = await h.as(manager).post(sls('/returns'), { orderId, lines: [{ orderLineId: lineId, quantity: 1 }] });
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [h.otherWorkspaceId]);
    expect((await h.as(h.admin).get(sls(`/returns/${ret.body.id}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).post(sls(`/returns/${ret.body.id}/receive`, h.otherWorkspaceId))).status).toBe(404);
  });
});
