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
  it('runs call logs, scoring, categories, help, canned replies, hours, estimates, and cohorts', async () => {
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

    const article = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/help-articles`, {
      title: 'How renewals work',
      body: 'Confirm the annual support plan before the due date.',
    });
    expect(article.status, JSON.stringify(article.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/help-articles/${article.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const canned = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/canned`, {
      name: 'Ticket received',
      body: 'We received your request and will reply shortly.',
    });
    expect(canned.status, JSON.stringify(canned.body)).toBe(201);
    const ready = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/canned/${canned.body.id}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('ready');

    const hours = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/hours`, {
      name: 'India desk',
      timezone: 'Asia/Kolkata',
      windowText: 'Mon-Fri 09:00-18:00',
    });
    expect(hours.status, JSON.stringify(hours.body)).toBe(201);
    const hoursLive = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/hours/${hours.body.id}/activate`);
    expect(hoursLive.status, JSON.stringify(hoursLive.body)).toBe(200);
    expect(hoursLive.body.status).toBe('live');

    const estimate = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/estimates`, {
      customer: 'Contoso',
      amount: 54000,
    });
    expect(estimate.status, JSON.stringify(estimate.body)).toBe(201);
    const sent = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/estimates/${estimate.body.id}/send`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.status).toBe('sent');
    const accepted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/estimates/${estimate.body.id}/accept`);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.status).toBe('accepted');

    const cohort = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/cohorts`, {
      name: 'Q4 buyers',
      size: 36,
    });
    expect(cohort.status, JSON.stringify(cohort.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/cohorts/${cohort.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');
  });
});
