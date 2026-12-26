import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let rep: TestUser;
let companyId: string;
let warehouseId: string;

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;

async function order(extra: Record<string, unknown> = {}) {
  const res = await h.as(rep).post(sls('/orders'), {
    companyId,
    warehouseId,
    lines: [
      { description: 'E2E consulting', quantity: 2, unitPrice: 50 },
      { description: 'E2E setup', quantity: 1, unitPrice: 100 },
    ],
    confirm: true,
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string; total: number };
}

async function invoiceFor(orderId: string) {
  const res = await h.as(rep).post(sls('/invoices'), { orderId });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string; amount: number };
}

const pay = (invoiceId: string, amount: number) => h.as(rep).post(sls('/payments'), { invoiceId, amount, reference: 'E2E' });

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls') ON CONFLICT DO NOTHING`, [ws]);
  }
  rep = await h.seedUser({ label: 'sls-rep', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Customer Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
  const warehouse = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/warehouses`, { code: 'E2E-WH', name: 'E2E Warehouse' });
  expect(warehouse.status).toBe(201);
  warehouseId = warehouse.body.id ?? warehouse.body.warehouse?.id;
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps sales away from employees', async () => {
    expect((await h.anon.get(sls('/orders'))).status).toBe(401);
    expect((await h.as(h.member).get(sls('/orders'))).status).toBe(403);
    expect((await h.as(h.member).post(sls('/orders'), {})).status).toBe(403);
  });

  it('serves the dashboard and lookups', async () => {
    for (const path of ['/dashboard', '/lookups/customers', '/lookups/items', '/lookups/warehouses', '/lookups/quotes', '/deliveries', '/payments']) {
      expect((await h.as(rep).get(sls(path))).status, path).toBe(200);
    }
  });
});

describe('order to cash', () => {
  it('confirms an order, invoices it and collects payment', async () => {
    const o = await order();
    expect(o.status).toBe('confirmed');
    expect(Number(o.total)).toBe(200);

    const inv = await invoiceFor(o.id);
    expect(Number(inv.amount)).toBe(200);

    const over = await pay(inv.id, 500);
    expect(over.status).toBe(422);

    const partial = await pay(inv.id, 120);
    expect(partial.status).toBe(201);
    expect(Number(partial.body.amountPaid)).toBe(120);

    const rest = await pay(inv.id, 80);
    expect(rest.body.status).toBe('paid');
    expect((await pay(inv.id, 1)).status).toBe(409);
  });

  it('reverses a payment and reopens the invoice', async () => {
    const inv = await invoiceFor((await order()).id);
    await pay(inv.id, 200);
    const paymentId = (await h.db.query<{ id: string }>(`SELECT id FROM sls_payments WHERE invoice_id = $1`, [inv.id])).rows[0]!.id;
    expect((await h.as(rep).post(sls(`/payments/${paymentId}/reverse`))).status).toBe(200);
    expect((await h.as(rep).post(sls(`/payments/${paymentId}/reverse`))).status).toBe(409);
    const reopened = await h.as(rep).get(sls(`/invoices/${inv.id}`));
    expect(Number(reopened.body.amountPaid)).toBe(0);
    expect(reopened.body.status).not.toBe('paid');
  });

  it('refuses to bill an order twice over', async () => {
    const o = await order();
    await invoiceFor(o.id);
    expect([409, 422]).toContain((await h.as(rep).post(sls('/invoices'), { orderId: o.id })).status);
  });

  it('cancels draft orders and refuses invalid ones', async () => {
    const draft = await order({ confirm: false });
    expect(draft.status).toBe('draft');
    expect((await h.as(rep).post(sls(`/orders/${draft.id}/cancel`))).status).toBe(200);
    expect((await h.as(rep).post(sls('/orders'), { companyId, warehouseId, lines: [] })).status).toBe(422);
    expect(
      (await h.as(rep).post(sls('/orders'), { companyId, warehouseId, lines: [{ description: 'x', quantity: 0, unitPrice: 1 }] })).status,
    ).toBe(422);
  });

  it('leaves sales-billed invoices to Sales, not CRM', async () => {
    const inv = await invoiceFor((await order()).id);
    const res = await h.as(h.admin).patch(`/api/v1/workspaces/${h.workspaceId}/crm/invoices/${inv.id}/status`, { status: 'paid' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CRM_INVOICE_MANAGED_IN_SALES');
  });
});

describe('workspace isolation', () => {
  it('refuses customers and warehouses from another workspace', async () => {
    const foreign = await h.as(h.admin).post(`/api/v1/workspaces/${h.otherWorkspaceId}/crm/companies`, { name: 'E2E Foreign Co' });
    const res = await h.as(h.admin).post(sls('/orders'), {
      companyId: foreign.body.id,
      warehouseId,
      lines: [{ description: 'E2E', quantity: 1, unitPrice: 1 }],
    });
    expect([404, 422]).toContain(res.status);
  });

  it('keeps orders and invoices inside their workspace', async () => {
    const o = await order();
    const inv = await invoiceFor(o.id);
    expect((await h.as(h.admin).get(sls(`/orders/${o.id}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).post(sls(`/orders/${o.id}/cancel`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).get(sls(`/invoices/${inv.id}`, h.otherWorkspaceId))).status).toBe(404);
    expect(
      (await h.as(h.admin).post(sls('/payments', h.otherWorkspaceId), { invoiceId: inv.id, amount: 1 })).status,
    ).toBe(404);
  });
});
