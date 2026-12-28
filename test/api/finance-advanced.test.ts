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
