import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'mfg'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite unify', () => {
  it('runs conversation history and campaign reports', async () => {
    const conversation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/conversations`, {
      contact: 'Northwind',
      channel: 'email',
      summary: 'Renewal follow-up',
    });
    expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/conversations/${conversation.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const report = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/campaign-reports`, {
      name: 'Spring launch',
      campaign: 'Spring launch',
      metric: 'leads',
    });
    expect(report.status, JSON.stringify(report.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/campaign-reports/${report.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');
  });
});
