import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'fin'), ($1, 'wrk'), ($1, 'peo') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite pulse', () => {
  it('runs affiliates, handoffs, tips, wishlists, shipping rules, petty cash, polls, and availability', async () => {
    const affiliate = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/affiliates`, {
      name: 'Northwind partners',
      code: 'NW-AFF',
    });
    expect(affiliate.status, JSON.stringify(affiliate.body)).toBe(201);
    const liveAffiliate = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/affiliates/${affiliate.body.id}/activate`);
    expect(liveAffiliate.status, JSON.stringify(liveAffiliate.body)).toBe(200);
    expect(liveAffiliate.body.status).toBe('live');

    const handoff = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/handoffs`, {
      ticket: 'T-1042',
      dest: 'Billing desk',
    });
    expect(handoff.status, JSON.stringify(handoff.body)).toBe(201);
    const handed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/handoffs/${handoff.body.id}/hand`);
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    expect(handed.body.status).toBe('handed');

    const tip = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/tips`, {
      receipt: 'R-88',
      amount: '40',
    });
    expect(tip.status, JSON.stringify(tip.body)).toBe(201);
    const recorded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/tips/${tip.body.id}/record`);
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.status).toBe('recorded');

    const wishlist = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/wishlists`, {
      email: 'mira@example.com',
      items: 'Desk lamp',
    });
    expect(wishlist.status, JSON.stringify(wishlist.body)).toBe(201);
    const kept = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/wishlists/${wishlist.body.id}/keep`);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.status).toBe('kept');

    const rule = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/shipping-rules`, {
      name: 'Metro free ship',
      rule: 'Free over 1500',
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const liveRule = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/shipping-rules/${rule.body.id}/activate`);
    expect(liveRule.status, JSON.stringify(liveRule.body)).toBe(200);
    expect(liveRule.body.status).toBe('live');

    const cash = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/petty-cash`, {
      name: 'Front desk float',
      floatAmount: '5000',
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const opened = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/petty-cash/${cash.body.id}/open`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.status).toBe('open');

    const poll = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/polls`, {
      question: 'Ship Friday or Monday?',
      options: 'Friday · Monday',
    });
    expect(poll.status, JSON.stringify(poll.body)).toBe(201);
    const openPoll = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/polls/${poll.body.id}/open`);
    expect(openPoll.status, JSON.stringify(openPoll.body)).toBe(200);
    expect(openPoll.body.status).toBe('open');

    const availability = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/availability`, {
      employee: 'Asha Rao',
      timeWindow: 'Mon–Fri 09:00–18:00',
    });
    expect(availability.status, JSON.stringify(availability.body)).toBe(201);
    const liveAvailability = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/availability/${availability.body.id}/publish`);
    expect(liveAvailability.status, JSON.stringify(liveAvailability.body)).toBe(200);
    expect(liveAvailability.body.status).toBe('live');
  });
});
