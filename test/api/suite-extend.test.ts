import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'peo'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite extend', () => {
  it('runs competitors, account plans, escalations, gift cards, reviews, lots, shift bids, and snapshots', async () => {
    const competitor = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/competitors`, {
      name: 'Northwind',
      notes: 'Price and delivery overlap',
    });
    expect(competitor.status, JSON.stringify(competitor.body)).toBe(201);
    const tracked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/competitors/${competitor.body.id}/track`);
    expect(tracked.status, JSON.stringify(tracked.body)).toBe(200);
    expect(tracked.body.status).toBe('tracked');

    const plan = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/account-plans`, {
      account: 'Northwind',
      objective: 'Renew and expand seats',
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const active = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/account-plans/${plan.body.id}/activate`);
    expect(active.status, JSON.stringify(active.body)).toBe(200);
    expect(active.body.status).toBe('active');

    const escalation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/escalations`, {
      name: 'Billing overdue',
      rule: 'Notify finance after 4 hours',
    });
    expect(escalation.status, JSON.stringify(escalation.body)).toBe(201);
    const liveEscalation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/escalations/${escalation.body.id}/activate`);
    expect(liveEscalation.status, JSON.stringify(liveEscalation.body)).toBe(200);
    expect(liveEscalation.body.status).toBe('live');

    const card = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/gift-cards`, {
      code: 'GIFT50',
      amount: 5000,
    });
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/gift-cards/${card.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const review = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/reviews`, {
      product: 'Desk lamp',
      rating: 5,
      body: 'Bright and quiet',
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/reviews/${review.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const lot = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/lots`, {
      sku: 'PUMP-100',
      lot: 'L-2026-12',
      qty: 40,
    });
    expect(lot.status, JSON.stringify(lot.body)).toBe(201);
    const released = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/lots/${lot.body.id}/release`);
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.status).toBe('released');

    const bid = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/bids`, {
      employee: 'Asha Rao',
      shift: 'Night desk',
    });
    expect(bid.status, JSON.stringify(bid.body)).toBe(201);
    const awarded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/bids/${bid.body.id}/award`);
    expect(awarded.status, JSON.stringify(awarded.body)).toBe(200);
    expect(awarded.body.status).toBe('awarded');

    const snapshot = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/snapshots`, {
      name: 'Q4 pipeline',
      metric: 'open deals',
    });
    expect(snapshot.status, JSON.stringify(snapshot.body)).toBe(201);
    const publishedSnapshot = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/snapshots/${snapshot.body.id}/publish`);
    expect(publishedSnapshot.status, JSON.stringify(publishedSnapshot.body)).toBe(200);
    expect(publishedSnapshot.body.status).toBe('published');
  });
});
