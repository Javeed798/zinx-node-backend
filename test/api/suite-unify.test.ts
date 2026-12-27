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
  it('runs conversation history, campaign reports, queues, macros, cash drawer, coupons, routings, and alerts', async () => {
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

    const queue = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/queues`, {
      name: 'Billing',
      team: 'Finance desk',
    });
    expect(queue.status, JSON.stringify(queue.body)).toBe(201);
    const liveQueue = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/queues/${queue.body.id}/activate`);
    expect(liveQueue.status, JSON.stringify(liveQueue.body)).toBe(200);
    expect(liveQueue.body.status).toBe('live');

    const macro = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/macros`, {
      name: 'Escalate billing',
      body: 'Tag billing, assign finance, and notify the owner.',
    });
    expect(macro.status, JSON.stringify(macro.body)).toBe(201);
    const ready = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/macros/${macro.body.id}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('ready');

    const drawer = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/drawer`, {
      register: 'Till 1',
      amount: 5000,
    });
    expect(drawer.status, JSON.stringify(drawer.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/drawer/${drawer.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');

    const coupon = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/coupons`, {
      code: 'SPRING10',
      percent: 10,
    });
    expect(coupon.status, JSON.stringify(coupon.body)).toBe(201);
    const liveCoupon = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/coupons/${coupon.body.id}/activate`);
    expect(liveCoupon.status, JSON.stringify(liveCoupon.body)).toBe(200);
    expect(liveCoupon.body.status).toBe('live');

    const routing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/routings`, {
      name: 'Pump assembly',
      steps: 'Cut, weld, inspect, pack',
    });
    expect(routing.status, JSON.stringify(routing.body)).toBe(201);
    const liveRouting = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/routings/${routing.body.id}/activate`);
    expect(liveRouting.status, JSON.stringify(liveRouting.body)).toBe(200);
    expect(liveRouting.body.status).toBe('live');

    const alert = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/alerts`, {
      name: 'Open tickets',
      metric: 'ticket backlog',
    });
    expect(alert.status, JSON.stringify(alert.body)).toBe(201);
    const closedAlert = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/alerts/${alert.body.id}/close`);
    expect(closedAlert.status, JSON.stringify(closedAlert.body)).toBe(200);
    expect(closedAlert.body.status).toBe('closed');
  });
});
