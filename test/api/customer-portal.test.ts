import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let sales: TestUser;
let companyId: string;
let invoiceId: string;

const salesPath = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/sales${rest}`;
const portal = (rest: string) => `/api/v1/public/customer-portal${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls'), ($1, 'svc') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  sales = await h.seedUser({ label: 'portal-sales', roles: ['admin'], memberships: [{ workspaceId: h.workspaceId, role: 'admin' }] });
  companyId = randomUUID();
  invoiceId = randomUUID();
  await h.db.query(
    `INSERT INTO crm_companies (id, workspace_id, name) VALUES ($1,$2,'Portal Buyer')`,
    [companyId, h.workspaceId],
  );
  await h.db.query(
    `INSERT INTO crm_invoices (id, workspace_id, company_id, invoice_number, amount, subtotal, tax_total, currency, status, amount_paid, issued_on, due_on)
     VALUES ($1,$2,$3,'INV-PORTAL-1',1180,1000,180,'INR','sent',0,current_date,current_date + 14)`,
    [invoiceId, h.workspaceId, companyId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('customer account portal', () => {
  it('invites a customer, signs in, pays from the account and opens a case', async () => {
    const invited = await h.as(sales).post(salesPath('/portal-users'), {
      companyId, email: `buyer-${Date.now()}@portal.test`, name: 'Portal Buyer',
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    const accepted = await h.anon.post(portal(`/${h.workspaceId}/invite/${invited.body.token}`), { password: 'Portal-Passw0rd!' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const token = accepted.body.token as string;

    const home = await h.anon.get(portal('/home'), { authorization: `Bearer ${token}` });
    expect(home.status, JSON.stringify(home.body)).toBe(200);
    expect(home.body.customerName).toBe('Portal Buyer');
    expect(home.body.invoices.some((row: { id: string }) => row.id === invoiceId)).toBe(true);

    const pay = await h.anon.post(portal(`/invoices/${invoiceId}/pay`), {}, { authorization: `Bearer ${token}` });
    expect(pay.status, JSON.stringify(pay.body)).toBe(200);
    expect(pay.body.path).toMatch(/^\/pay\//);

    const opened = await h.anon.post(portal('/cases'), { subject: 'Need a copy invoice', description: 'Please resend INV-PORTAL-1' }, { authorization: `Bearer ${token}` });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.number).toMatch(/^TKT/);
    const replied = await h.anon.post(portal(`/cases/${opened.body.id}/reply`), { body: 'Still waiting on the copy' }, { authorization: `Bearer ${token}` });
    expect(replied.status, JSON.stringify(replied.body)).toBe(200);
    expect(replied.body.events.some((row: { body: string }) => row.body === 'Still waiting on the copy')).toBe(true);

    const statement = await h.anon.get(portal('/statement'), { authorization: `Bearer ${token}` });
    expect(statement.status, JSON.stringify(statement.body)).toBe(200);
    expect(statement.body.invoices.some((row: { number: string }) => row.number === 'INV-PORTAL-1')).toBe(true);

    const login = await h.anon.post(portal(`/${h.workspaceId}/login`), { email: invited.body.email, password: 'Portal-Passw0rd!' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body.token).toBeTruthy();
  });
});
