import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'svc'), ($1, 'peo'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite cliff', () => {
  it('runs MDM, browser controls, SIEM, device health, IT alerts, observability, admin lookup, access reviews, and app analytics', async () => {
    const mdm = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/mdm`, {
      device: 'Till phone',
      policy: 'Kiosk policy',
    });
    expect(mdm.status, JSON.stringify(mdm.body)).toBe(201);
    const enrolled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/mdm/${mdm.body.id}/enroll`);
    expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
    expect(enrolled.body.status).toBe('enrolled');

    const browser = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/browser-controls`, {
      profile: 'Staff browser',
      rule: 'Block unknown extensions',
    });
    expect(browser.status, JSON.stringify(browser.body)).toBe(201);
    const enforced = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/browser-controls/${browser.body.id}/enforce`);
    expect(enforced.status, JSON.stringify(enforced.body)).toBe(200);
    expect(enforced.body.status).toBe('enforced');

    const siem = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/siem`, {
      source: 'Mail gateway',
      event: 'Failed admin login',
    });
    expect(siem.status, JSON.stringify(siem.body)).toBe(201);
    const investigated = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/siem/${siem.body.id}/investigate`);
    expect(investigated.status, JSON.stringify(investigated.body)).toBe(200);
    expect(investigated.body.status).toBe('investigated');

    const health = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/device-health`, {
      device: 'Till 2',
      score: '86',
    });
    expect(health.status, JSON.stringify(health.body)).toBe(201);
    const reviewedHealth = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/device-health/${health.body.id}/review`);
    expect(reviewedHealth.status, JSON.stringify(reviewedHealth.body)).toBe(200);
    expect(reviewedHealth.body.status).toBe('reviewed');

    const alert = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/alerts`, {
      source: 'Compute',
      alert: 'Disk 92%',
    });
    expect(alert.status, JSON.stringify(alert.body)).toBe(201);
    const acknowledged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/alerts/${alert.body.id}/acknowledge`);
    expect(acknowledged.status, JSON.stringify(acknowledged.body)).toBe(200);
    expect(acknowledged.body.status).toBe('acknowledged');

    const watch = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/observability`, {
      target: 'Checkout API',
      metric: 'p95 latency',
    });
    expect(watch.status, JSON.stringify(watch.body)).toBe(201);
    const monitored = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/observability/${watch.body.id}/monitor`);
    expect(monitored.status, JSON.stringify(monitored.body)).toBe(200);
    expect(monitored.body.status).toBe('monitored');

    const lookup = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/admin-lookup`, {
      lookup: 'Inactive users',
      resource: 'Directory',
    });
    expect(lookup.status, JSON.stringify(lookup.body)).toBe(201);
    const resolved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/admin-lookup/${lookup.body.id}/resolve`);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.status).toBe('resolved');

    const review = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/access-reviews`, {
      person: 'Priya Shah',
      entitlement: 'Finance write',
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    const reviewed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/access-reviews/${review.body.id}/review`);
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    expect(reviewed.body.status).toBe('reviewed');

    const analytics = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/app-analytics`, {
      app: 'Storefront',
      event: 'Add to cart',
    });
    expect(analytics.status, JSON.stringify(analytics.body)).toBe(201);
    const tracked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/app-analytics/${analytics.body.id}/track`);
    expect(tracked.status, JSON.stringify(tracked.body)).toBe(200);
    expect(tracked.body.status).toBe('tracked');
  });
});
