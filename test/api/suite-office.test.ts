import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'peo') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite office', () => {
  it('runs writer, wiki, shared inbox, todos, cards, visitors, guides, and bugs', async () => {
    const doc = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/writer`, {
      title: 'Launch note',
      body: 'Ship the desks.',
    });
    expect(doc.status, JSON.stringify(doc.body)).toBe(201);
    const publishedDoc = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/writer/${doc.body.id}/publish`);
    expect(publishedDoc.status, JSON.stringify(publishedDoc.body)).toBe(200);
    const publicDoc = await h.as(h.admin).get(`/api/v1/public/suite/write/${h.workspaceId}/${publishedDoc.body.slug}`);
    expect(publicDoc.status, JSON.stringify(publicDoc.body)).toBe(200);
    expect(publicDoc.body.title).toBe('Launch note');

    const sales = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/office`, {
      kind: 'sales_document',
      title: 'Q4 proposal',
      body: 'Scope, timeline, and price.',
      audience: 'Northwind',
    });
    expect(sales.status, JSON.stringify(sales.body)).toBe(201);
    const publishedSales = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/office/${sales.body.id}/publish`);
    expect(publishedSales.status, JSON.stringify(publishedSales.body)).toBe(200);
    const publicSales = await h.as(h.admin).get(`/api/v1/public/suite/office/${h.workspaceId}/${publishedSales.body.slug}`);
    expect(publicSales.status, JSON.stringify(publicSales.body)).toBe(200);
    expect(publicSales.body.title).toBe('Q4 proposal');

    const collateral = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/office`, {
      kind: 'collateral',
      title: 'Product one-pager',
      body: 'What Holqen Office ships.',
    });
    expect(collateral.status, JSON.stringify(collateral.body)).toBe(201);

    const space = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/wiki`, {
      name: 'Handbook',
      slug: 'handbook',
    });
    expect(space.status, JSON.stringify(space.body)).toBe(201);
    const page = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/wiki/${space.body.id}/pages`, {
      title: 'Welcome',
      slug: 'welcome',
      body: 'Start here.',
      published: true,
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const publicWiki = await h.as(h.admin).get(`/api/v1/public/suite/wiki/${h.workspaceId}/handbook/welcome`);
    expect(publicWiki.status, JSON.stringify(publicWiki.body)).toBe(200);
    expect(publicWiki.body.title).toBe('Welcome');

    const inbox = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/inbox`, {
      name: 'Support',
      address: 'support@holqen.example',
    });
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(201);
    const message = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/inbox/${inbox.body.id}/messages`, {
      fromName: 'Asha',
      fromEmail: 'asha@holqen.example',
      subject: 'Need help',
      body: 'Please call back.',
    });
    expect(message.status, JSON.stringify(message.body)).toBe(201);

    const list = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/todos`, { name: 'Launch' });
    expect(list.status, JSON.stringify(list.body)).toBe(201);
    const item = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/todos/${list.body.id}/items`, {
      title: 'Publish wiki',
      dueOn: '2026-12-28',
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const done = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/todos/items/${item.body.id}/done`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.done).toBe(true);

    const card = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/cards`, {
      name: 'Javeed Sharif',
      slug: 'javeed',
      title: 'Admin',
      company: 'Holqen',
      email: 'nub@holqen.example',
      phone: '+910000000000',
      published: true,
    });
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    const publicCard = await h.as(h.admin).get(`/api/v1/public/suite/cards/${h.workspaceId}/javeed`);
    expect(publicCard.status, JSON.stringify(publicCard.body)).toBe(200);
    expect(publicCard.body.name).toBe('Javeed Sharif');

    const visitor = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/visitors`, {
      name: 'Ravi',
      company: 'Northwind',
      hostName: 'Javeed',
      purpose: 'Kickoff',
    });
    expect(visitor.status, JSON.stringify(visitor.body)).toBe(201);
    const checkout = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/visitors/${visitor.body.id}/checkout`);
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
    expect(checkout.body.checkedOutAt).toBeTruthy();

    const guide = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/guides`, {
      name: 'First week',
      body: 'Get set up.',
    });
    expect(guide.status, JSON.stringify(guide.body)).toBe(201);
    const step = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/guides/${guide.body.id}/steps`, {
      title: 'Open Work',
      body: 'Go to the Work home.',
    });
    expect(step.status, JSON.stringify(step.body)).toBe(201);

    const bug = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/bugs`, {
      title: 'Login flicker',
      body: 'The home page flashes once.',
      severity: 'low',
    });
    expect(bug.status, JSON.stringify(bug.body)).toBe(201);
    const resolved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/bugs/${bug.body.id}/status`, {
      status: 'resolved',
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.status).toBe('resolved');
  });
});
