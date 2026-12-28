import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'svc'), ($1, 'fin'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite settle', () => {
  it('runs call logs, scoring, and categories', async () => {
    const call = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/call-logs`, {
      contact: 'Northwind',
      direction: 'outbound',
      minutes: 12,
      outcome: 'Asked for a renewal quote.',
    });
    expect(call.status, JSON.stringify(call.body)).toBe(201);
    const followed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/call-logs/${call.body.id}/follow`);
    expect(followed.status, JSON.stringify(followed.body)).toBe(200);
    expect(followed.body.status).toBe('followed');

    const rule = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/scoring`, {
      name: 'Demo requested',
      points: 20,
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const live = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/scoring/${rule.body.id}/activate`);
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(live.body.status).toBe('live');

    const category = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/categories`, {
      name: 'Support plans',
    });
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    const archived = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/categories/${category.body.id}/archive`);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body.status).toBe('archived');
  });
});
