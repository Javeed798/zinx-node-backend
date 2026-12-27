import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;

const fin = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/finance${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  accountant = await h.seedUser({ label: 'fin-advanced', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

describe('finance advanced', () => {
  it('records unapplied cash and applies it to an open invoice', async () => {
    const companyId = randomUUID();
    const invoiceId = randomUUID();
    await h.db.query(
      `INSERT INTO crm_companies (id, workspace_id, name) VALUES ($1, $2, 'Cash customer')`,
      [companyId, h.workspaceId],
    );
    await h.db.query(
      `INSERT INTO crm_invoices (id, workspace_id, company_id, invoice_number, amount, currency, status, amount_paid, issued_on, due_on)
       VALUES ($1, $2, $3, 'INV-CA-1', 400, 'USD', 'sent', 0, current_date, current_date)`,
      [invoiceId, h.workspaceId, companyId],
    );

    const receipt = await h.as(accountant).post(fin('/cash-receipts'), { companyId, amount: 400, method: 'bank_transfer' });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    expect(receipt.body.unapplied).toBe(400);

    const applied = await h.as(accountant).post(fin(`/cash-receipts/${receipt.body.id}/apply`), { invoiceId });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.receipt.unapplied).toBe(0);

    const invoice = await h.db.query(`SELECT status, amount_paid::float AS paid FROM crm_invoices WHERE id = $1`, [invoiceId]);
    expect(invoice.rows[0].status).toBe('paid');
    expect(invoice.rows[0].paid).toBe(400);

    const payments = await h.db.query(`SELECT reference FROM sls_payments WHERE invoice_id = $1`, [invoiceId]);
    expect(payments.rows[0].reference).toMatch(/^CA-/);

    const desk = await h.as(accountant).get(fin('/cash-application'));
    expect(desk.status, JSON.stringify(desk.body)).toBe(200);
    expect(desk.body.unapplied).toBe(0);
  });

  it('posts the application on the receipt date when that date is ahead of UTC today', async () => {
    const companyId = randomUUID();
    const invoiceId = randomUUID();
    const receivedOn = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await h.db.query(
      `INSERT INTO crm_companies (id, workspace_id, name) VALUES ($1, $2, 'Dated cash customer')`,
      [companyId, h.workspaceId],
    );
    await h.db.query(
      `INSERT INTO crm_invoices (id, workspace_id, company_id, invoice_number, amount, currency, status, amount_paid, issued_on, due_on)
       VALUES ($1, $2, $3, 'INV-CA-DATE', 150, 'USD', 'sent', 0, current_date, current_date)`,
      [invoiceId, h.workspaceId, companyId],
    );
    const receipt = await h.as(accountant).post(fin('/cash-receipts'), { companyId, amount: 150, method: 'bank_transfer', receivedOn });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    const applied = await h.as(accountant).post(fin(`/cash-receipts/${receipt.body.id}/apply`), { invoiceId });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const journal = await h.db.query<{ entry_date: string }>(
      `SELECT entry_date::text AS entry_date FROM fin_journal_entries WHERE id = $1`,
      [applied.body.journalId],
    );
    expect(journal.rows[0]?.entry_date.slice(0, 10)).toBe(receivedOn);
  });

  it('seeds secondary books and returns a tax trial balance', async () => {
    const books = await h.as(accountant).get(fin('/books'));
    expect(books.status, JSON.stringify(books.body)).toBe(200);
    expect(books.body.items.some((b: { kind: string }) => b.kind === 'tax')).toBe(true);
    const tax = books.body.items.find((b: { kind: string }) => b.kind === 'tax');
    const tb = await h.as(accountant).get(fin(`/books/${tax.id}/trial-balance`));
    expect(tb.status, JSON.stringify(tb.body)).toBe(200);
    expect(tb.body.totals).toMatchObject({ debit: expect.any(Number), credit: expect.any(Number) });
  });

  it('reads the close pack, FX exposure and payment runs', async () => {
    const pack = await h.as(accountant).get(fin('/close-pack'));
    expect(pack.status, JSON.stringify(pack.body)).toBe(200);
    expect(Array.isArray(pack.body.items)).toBe(true);

    const fx = await h.as(accountant).get(fin('/fx-exposure'));
    expect(fx.status, JSON.stringify(fx.body)).toBe(200);

    const runs = await h.as(accountant).get(fin('/payment-runs'));
    expect(runs.status, JSON.stringify(runs.body)).toBe(200);
    expect(Array.isArray(runs.body.items)).toBe(true);
  });

  it('previews deferred tax from fixed-asset book differences', async () => {
    const created = await h.as(accountant).post(fin('/assets'), {
      name: 'Tax book laptop', cost: 2400, salvage: 0, usefulLifeMonths: 36, acquiredOn: '2026-01-15', method: 'straight_line', taxMethod: 'macrs',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const dep = await h.as(accountant).post(fin('/assets/depreciate'), { through: '2026-02-28' });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    const preview = await h.as(accountant).get(fin('/deferred-tax/preview'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.temporaryDiff).not.toBe(0);
  });

  it('writes a finance credit hold through to sales terms', async () => {
    const companyId = randomUUID();
    await h.db.query(`INSERT INTO crm_companies (id, workspace_id, name) VALUES ($1, $2, 'Hold customer')`, [companyId, h.workspaceId]);
    const saved = await h.as(accountant).put(fin('/credit'), { companyId, creditLimit: 1500, hold: true, notes: 'Overdue and disputed' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const terms = await h.db.query(`SELECT credit_limit::float AS limit, credit_hold AS hold FROM sls_customer_terms WHERE company_id = $1`, [companyId]);
    expect(terms.rows[0].hold).toBe(true);
    expect(terms.rows[0].limit).toBe(1500);
  });
});
