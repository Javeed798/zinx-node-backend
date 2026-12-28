import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'svc'), ($1, 'peo'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite channels', () => {
  it('records a contract', async () => {
    const contract = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/legal-contracts`, {
      title: 'MSA',
      counterparty: 'Northwind',
      body: 'Services agreement',
    });
    expect(contract.status, JSON.stringify(contract.body)).toBe(201);
  });
});
