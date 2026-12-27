import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'peo'), ($1, 'wrk'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite fjord', () => {
  it('runs demo requests, delivery exceptions, SLA breaches, rain checks, size guides, shift premiums, blockers, and watchlists', async () => {
    const demo = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/demos`, {
      account: 'Northwind',
      topic: 'Close pipeline walkthrough',
    });
    expect(demo.status, JSON.stringify(demo.body)).toBe(201);
    const scheduled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/demos/${demo.body.id}/schedule`);
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
    expect(scheduled.body.status).toBe('scheduled');

    const exception = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/exceptions`, {
      delivery: 'DL-20',
      reason: 'Address incomplete',
    });
    expect(exception.status, JSON.stringify(exception.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/exceptions/${exception.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const breach = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/breaches`, {
      ticket: 'TKT-26',
      sla: 'First reply 4h',
    });
    expect(breach.status, JSON.stringify(breach.body)).toBe(201);
    const raised = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/breaches/${breach.body.id}/raise`);
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.status).toBe('raised');

    const raincheck = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/rainchecks`, {
      register: 'Till 2',
      item: 'Oak shelf',
    });
    expect(raincheck.status, JSON.stringify(raincheck.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/rainchecks/${raincheck.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const guide = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/guides`, {
      product: 'Oak shelf',
      chart: 'S 90 / M 110',
    });
    expect(guide.status, JSON.stringify(guide.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/guides/${guide.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const premium = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/premiums`, {
      employee: 'Priya Shah',
      amount: '450',
    });
    expect(premium.status, JSON.stringify(premium.body)).toBe(201);
    const approved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/premiums/${premium.body.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');

    const blocker = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/blockers`, {
      item: 'Checkout copy',
      blocker: 'Waiting on legal',
    });
    expect(blocker.status, JSON.stringify(blocker.body)).toBe(201);
    const blockerRaised = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/blockers/${blocker.body.id}/raise`);
    expect(blockerRaised.status, JSON.stringify(blockerRaised.body)).toBe(200);
    expect(blockerRaised.body.status).toBe('raised');

    const watchlist = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/watchlists`, {
      name: 'Close rate',
      metric: 'Win rate',
    });
    expect(watchlist.status, JSON.stringify(watchlist.body)).toBe(201);
    const watched = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/watchlists/${watchlist.body.id}/watch`);
    expect(watched.status, JSON.stringify(watched.body)).toBe(200);
    expect(watched.body.status).toBe('watched');
  });
});
