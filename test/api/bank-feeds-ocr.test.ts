import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let accountant: TestUser;
let bankId: string;

const fin = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/finance${rest}`;
const people = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/people${rest}`;

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'fin'), ($1, 'peo'), ($1, 'scm') ON CONFLICT DO NOTHING`, [ws]);
  }
  accountant = await h.seedUser({ label: 'fin-feeds', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  expect((await h.as(h.admin).patch(fin('/settings'), { fiscalYearStartMonth: 1 })).status).toBe(200);
  const bank = await h.as(accountant).post(fin('/bank-accounts'), {
    newAccount: { code: `FD-BANK-${Date.now() % 1e5}`, name: 'Feed operating' },
    name: 'Operating feed',
    bankName: 'Feed Bank',
    accountMask: '4242',
  });
  expect(bank.status, JSON.stringify(bank.body)).toBe(201);
  bankId = bank.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('bank feeds', () => {
  it('connects a sandbox feed, syncs lines into a statement, and stays idempotent', async () => {
    const denied = await h.as(h.member).get(fin('/bank-feeds'));
    expect(denied.status).toBe(403);

    const connected = await h.as(accountant).post(fin('/bank-feeds'), { bankAccountId: bankId, provider: 'sandbox', institutionName: 'Feed Bank' });
    expect(connected.status, JSON.stringify(connected.body)).toBe(201);

    const first = await h.as(accountant).post(fin(`/bank-feeds/${connected.body.id}/sync`));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.imported).toBeGreaterThan(0);
    expect(first.body.statementId).toBeTruthy();

    const statement = await h.as(accountant).get(fin(`/bank-statements/${first.body.statementId}`));
    expect(statement.status).toBe(200);
    expect(statement.body.lines.length).toBe(first.body.imported);
    expect(statement.body.statement.status ?? statement.body.statement).toBeTruthy();

    const second = await h.as(accountant).post(fin(`/bank-feeds/${connected.body.id}/sync`));
    expect(second.status).toBe(200);
    expect(second.body.imported).toBe(0);

    const listed = await h.as(accountant).get(fin('/bank-feeds'));
    expect(listed.body.items[0].transactions).toBeGreaterThan(0);
  });

  it('imports OFX onto an ofx feed and dedupes FITIDs', async () => {
    const accounts = await h.as(accountant).post(fin('/bank-accounts'), {
      newAccount: { code: `FD-OFX-${Date.now() % 1e5}`, name: 'OFX bank' },
      name: 'OFX operating',
    });
    expect(accounts.status).toBe(201);
    const feed = await h.as(accountant).post(fin('/bank-feeds'), { bankAccountId: accounts.body.id, provider: 'ofx' });
    expect(feed.status).toBe(201);
    const ofx = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261220<TRNAMT>-42.50<FITID>FIT-1001<NAME>Cafe Mosaic<MEMO>Team lunch</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261221<TRNAMT>1200.00<FITID>FIT-1002<NAME>Customer receipt</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const form = new FormData();
    form.append('file', new Blob([ofx], { type: 'text/plain' }), 'statement.ofx');
    const imported = await h.as(accountant).post(fin(`/bank-feeds/${feed.body.id}/import`), form);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.body.imported).toBe(2);

    const again = new FormData();
    again.append('file', new Blob([ofx], { type: 'text/plain' }), 'statement.ofx');
    const dup = await h.as(accountant).post(fin(`/bank-feeds/${feed.body.id}/import`), again);
    expect(dup.status).toBe(200);
    expect(dup.body.imported).toBe(0);
  });
});

describe('receipt and bill capture', () => {
  it('reads a text receipt into a draft expense and enforces receipt policy', async () => {
    await h.db.query(
      `INSERT INTO peo_employees (id, organization_id, workspace_id, user_id, first_name, last_name, email, job_title, join_date, created_by)
       SELECT gen_random_uuid(), $1, $2, $3, 'Feed', 'Admin', $4, 'Admin', '2024-01-01', $3
        WHERE NOT EXISTS (SELECT 1 FROM peo_employees WHERE workspace_id = $2 AND user_id = $3 AND deleted_at IS NULL)`,
      [h.organizationId, h.workspaceId, h.admin.id, h.admin.email],
    );
    const receipt = `Cafe Mosaic
Date: 2026-12-18
GSTIN: 29ABCDE1234F1Z5
Total: INR 860.00
Tax: 40.00
Team lunch`;
    const form = new FormData();
    form.append('file', new Blob([receipt], { type: 'text/plain' }), 'lunch.txt');
    const captured = await h.as(h.admin).post(people('/expenses/captures'), form);
    expect(captured.status, JSON.stringify(captured.body)).toBe(201);
    expect(captured.body.extracted.amount).toBe(860);
    expect(captured.body.extracted.date).toBe('2026-12-18');

    const confirmed = await h.as(h.admin).post(people(`/expenses/captures/${captured.body.id}/confirm`), {
      category: 'Meals',
      amount: 860,
      expenseDate: '2026-12-18',
      description: 'Team lunch',
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);

    const policy = await h.as(accountant).put(fin('/expense-policy'), { requireReceipt: true, receiptRequiredAbove: 0, categoryLimits: { Meals: 5000 } });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);

    const bare = await h.as(h.admin).post(people('/expenses'), {
      category: 'Travel',
      amount: 100,
      currency: 'INR',
      expenseDate: '2026-12-18',
      description: 'No receipt claim',
    });
    expect(bare.status).toBe(201);
    const blocked = await h.as(h.admin).post(people(`/expenses/${bare.body.id}/submit`));
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('EXPENSE_RECEIPT_REQUIRED');

    const withReceipt = await h.as(h.admin).post(people(`/expenses/${confirmed.body.id}/submit`));
    expect(withReceipt.status, JSON.stringify(withReceipt.body)).toBe(200);
  });

  it('captures a vendor bill as a draft invoice', async () => {
    const vendorId = (
      await h.db.query<{ id: string }>(
        `INSERT INTO scm_vendors (id, organization_id, workspace_id, code, name, status, currency)
         VALUES (gen_random_uuid(), $1, $2, $3, 'Mosaic Supplies', 'active', 'INR') RETURNING id`,
        [h.organizationId, h.workspaceId, `V-OCR-${Date.now() % 1e5}`],
      )
    ).rows[0]!.id;

    const bill = `Mosaic Supplies
Tax Invoice
Invoice No: INV-7781
Date: 2026-12-15
Total: 2450.00
Tax: 150.00`;
    const form = new FormData();
    form.append('file', new Blob([bill], { type: 'text/plain' }), 'bill.txt');
    const captured = await h.as(h.admin).post(fin('/bill-captures'), form);
    expect(captured.status, JSON.stringify(captured.body)).toBe(201);
    expect(captured.body.extracted.invoiceNo).toBe('INV-7781');
    expect(captured.body.extracted.amount).toBe(2450);

    const confirmed = await h.as(h.admin).post(fin(`/bill-captures/${captured.body.id}/confirm`), {
      vendorId,
      vendorInvoiceNo: 'INV-7781',
      invoiceDate: '2026-12-15',
      amount: 2450,
      taxAmount: 150,
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);
    const row = await h.db.query<{ status: string; source: string; total: string }>(`SELECT status, source, total::text FROM scm_vendor_invoices WHERE id = $1`, [confirmed.body.id]);
    expect(row.rows[0]?.status).toBe('draft');
    expect(row.rows[0]?.source).toBe('ocr');
  });
});
