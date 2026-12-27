import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'peo'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite operate', () => {
  it('runs price books, packages, discounts, templates, territories, upsell, feedback, checks, and funnels', async () => {
    const book = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/price-books`, {
      name: 'India list',
      currency: 'INR',
    });
    expect(book.status, JSON.stringify(book.body)).toBe(201);
    const live = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/price-books/${book.body.id}/activate`);
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(live.body.status).toBe('live');

    const pack = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/packages`, {
      name: 'Starter kit',
      amount: 24000,
    });
    expect(pack.status, JSON.stringify(pack.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/packages/${pack.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const discount = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/discounts`, {
      name: 'Year-end',
      percent: 12,
    });
    expect(discount.status, JSON.stringify(discount.body)).toBe(201);
    const ended = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/discounts/${discount.body.id}/end`);
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.status).toBe('ended');

    const template = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/templates`, {
      name: 'Renewal note',
      subject: 'Your renewal is due',
      body: 'Please confirm the annual support plan.',
    });
    expect(template.status, JSON.stringify(template.body)).toBe(201);
    const ready = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/templates/${template.body.id}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('ready');

    const territory = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/territories`, {
      name: 'South',
      region: 'Karnataka',
      owner: 'Asha',
    });
    expect(territory.status, JSON.stringify(territory.body)).toBe(201);
    const archived = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/territories/${territory.body.id}/archive`);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body.status).toBe('archived');

    const upsell = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/upsell`, {
      account: 'Northwind',
      offer: 'Priority support',
      amount: 36000,
    });
    expect(upsell.status, JSON.stringify(upsell.body)).toBe(201);
    const won = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/upsell/${upsell.body.id}/won`);
    expect(won.status, JSON.stringify(won.body)).toBe(200);
    expect(won.body.status).toBe('won');

    const nps = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/nps`, {
      account: 'Contoso',
      score: 9,
      comment: 'Onboarding felt clear.',
    });
    expect(nps.status, JSON.stringify(nps.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/nps/${nps.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');

    const check = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/checks`, {
      candidate: 'Meera Shah',
      kind: 'employment',
    });
    expect(check.status, JSON.stringify(check.body)).toBe(201);
    const cleared = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/checks/${check.body.id}/clear`);
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.status).toBe('cleared');

    const funnel = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/funnels`, {
      name: 'Lead to close',
      stages: 'Lead, Qualified, Won',
      conversion: 18,
    });
    expect(funnel.status, JSON.stringify(funnel.body)).toBe(201);
    const funnelClosed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/funnels/${funnel.body.id}/close`);
    expect(funnelClosed.status, JSON.stringify(funnelClosed.body)).toBe(200);
    expect(funnelClosed.body.status).toBe('closed');
  });
});
