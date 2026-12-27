import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'sls'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite growth', () => {
  it('runs loyalty, listings, bio pages, community, routes, checkout, practice, and presentations', async () => {
    const program = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/loyalty`, {
      name: 'Launch club',
      pointsPerCurrency: 1,
    });
    expect(program.status, JSON.stringify(program.body)).toBe(201);
    const member = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/loyalty/${program.body.id}/members`, {
      name: 'Asha',
      email: 'asha@holqen.example',
    });
    expect(member.status, JSON.stringify(member.body)).toBe(201);
    const points = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/loyalty/members/${member.body.id}/points`, { points: 25 });
    expect(points.status, JSON.stringify(points.body)).toBe(200);
    expect(points.body.points).toBe(25);

    const listing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/listings`, {
      name: 'Holqen Studio',
      slug: 'holqen-studio',
      address: '12 MG Road, Bengaluru',
      phone: '+910000000000',
      hours: '9am to 6pm',
      published: true,
    });
    expect(listing.status, JSON.stringify(listing.body)).toBe(201);
    const publicListing = await h.as(h.admin).get(`/api/v1/public/suite/listings/${h.workspaceId}/holqen-studio`);
    expect(publicListing.status, JSON.stringify(publicListing.body)).toBe(200);
    expect(publicListing.body.name).toBe('Holqen Studio');

    const bio = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/bio`, {
      title: 'Holqen',
      slug: 'holqen',
      headline: 'One company desk',
      published: true,
    });
    expect(bio.status, JSON.stringify(bio.body)).toBe(201);
    const bioLink = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/bio/${bio.body.id}/links`, {
      label: 'Launch site',
      href: 'https://holqen.example/launch',
    });
    expect(bioLink.status, JSON.stringify(bioLink.body)).toBe(201);
    const publicBio = await h.as(h.admin).get(`/api/v1/public/suite/bio/${h.workspaceId}/holqen`);
    expect(publicBio.status, JSON.stringify(publicBio.body)).toBe(200);
    expect(publicBio.body.links).toHaveLength(1);

    const space = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/community`, {
      name: 'Customers',
      description: 'Launch feedback',
    });
    expect(space.status, JSON.stringify(space.body)).toBe(201);
    const thread = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/community/${space.body.id}/threads`, {
      title: 'First impression',
      body: 'The site looks ready.',
    });
    expect(thread.status, JSON.stringify(thread.body)).toBe(201);
    const reply = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/community/threads/${thread.body.id}/replies`, {
      body: 'Thanks for checking.',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);

    const route = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/routes`, {
      name: 'Monday visits',
      visitOn: '2026-12-28',
    });
    expect(route.status, JSON.stringify(route.body)).toBe(201);
    const stop = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/routes/${route.body.id}/stops`, {
      name: 'Acme',
      address: '21 Park Street',
    });
    expect(stop.status, JSON.stringify(stop.body)).toBe(201);
    const visited = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/routes/stops/${stop.body.id}/visit`);
    expect(visited.status, JSON.stringify(visited.body)).toBe(200);
    expect(visited.body.visited).toBe(true);

    const checkout = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/checkout`, {
      name: 'Launch deposit',
      slug: 'launch-deposit',
      amount: 1500,
      currency: 'INR',
      published: true,
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
    const paid = await h.as(h.admin).post(`/api/v1/public/suite/checkout/${h.workspaceId}/launch-deposit`, {
      payerName: 'Asha',
      payerEmail: 'asha@holqen.example',
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.status).toBe('recorded');

    const client = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/practice`, {
      name: 'Northwind Books',
      email: 'books@holqen.example',
    });
    expect(client.status, JSON.stringify(client.body)).toBe(201);
    const engagement = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/practice/${client.body.id}/engagements`, {
      name: 'Year-end close',
    });
    expect(engagement.status, JSON.stringify(engagement.body)).toBe(201);
    const hours = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/practice/engagements/${engagement.body.id}/hours`, {
      hours: 2,
    });
    expect(hours.status, JSON.stringify(hours.body)).toBe(200);
    expect(Number(hours.body.hours)).toBe(2);

    const deck = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/presentations`, { name: 'Launch review' });
    expect(deck.status, JSON.stringify(deck.body)).toBe(201);
    const slide = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/presentations/${deck.body.id}/slides`, {
      title: 'What shipped',
      body: 'Sites, listings, and checkout.',
    });
    expect(slide.status, JSON.stringify(slide.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/presentations/${deck.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const publicDeck = await h.as(h.admin).get(`/api/v1/public/suite/deck/${h.workspaceId}/${published.body.slug}`);
    expect(publicDeck.status, JSON.stringify(publicDeck.body)).toBe(200);
    expect(publicDeck.body.name).toBe('Launch review');
  });
});
