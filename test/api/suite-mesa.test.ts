import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'sls'), ($1, 'svc'), ($1, 'scm'), ($1, 'shp'), ($1, 'pos'), ($1, 'fin'), ($1, 'wrk'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite mesa', () => {
  it('runs contract renewals, customer assets, transportation, recommendations, gift receipts, profitability, dependencies, and emissions', async () => {
    const renewal = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/renewals`, {
      account: 'Northwind',
      term: '12 months',
    });
    expect(renewal.status, JSON.stringify(renewal.body)).toBe(201);
    const renewed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/renewals/${renewal.body.id}/renew`);
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
    expect(renewed.body.status).toBe('renewed');

    const asset = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/customer-assets`, {
      customer: 'Northwind',
      asset: 'Oak shelf unit',
    });
    expect(asset.status, JSON.stringify(asset.body)).toBe(201);
    const installed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/customer-assets/${asset.body.id}/install`);
    expect(installed.status, JSON.stringify(installed.body)).toBe(200);
    expect(installed.body.status).toBe('installed');

    const transport = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/transport`, {
      shipment: 'SHP-44',
      carrier: 'Blue line',
    });
    expect(transport.status, JSON.stringify(transport.body)).toBe(201);
    const dispatched = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/transport/${transport.body.id}/dispatch`);
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    expect(dispatched.body.status).toBe('dispatched');

    const recommendation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/recommendations`, {
      product: 'Oak shelf',
      related: 'Oak bracket',
    });
    expect(recommendation.status, JSON.stringify(recommendation.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/recommendations/${recommendation.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const gift = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/gift-receipts`, {
      register: 'Till 2',
      receipt: 'R-901',
    });
    expect(gift.status, JSON.stringify(gift.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/gift-receipts/${gift.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const profit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/profitability`, {
      segment: 'Retail',
      margin: '32%',
    });
    expect(profit.status, JSON.stringify(profit.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/profitability/${profit.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const dependency = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/dependencies`, {
      task: 'Checkout copy',
      depends: 'Legal review',
    });
    expect(dependency.status, JSON.stringify(dependency.body)).toBe(201);
    const linked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/dependencies/${dependency.body.id}/link`);
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.status).toBe('linked');

    const emission = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/emissions`, {
      source: 'Warehouse heat',
      amount: '12 tCO2e',
    });
    expect(emission.status, JSON.stringify(emission.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/emissions/${emission.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');
  });
});
