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

describe('suite marsh', () => {
  it('runs quarterly business reviews, loading slips, spare requests, cash counts, lookbooks, uniforms, parking lots, and annotations', async () => {
    const qbr = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/qbrs`, {
      account: 'Northwind',
      notes: 'Q4 renewal review',
    });
    expect(qbr.status, JSON.stringify(qbr.body)).toBe(201);
    const held = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/qbrs/${qbr.body.id}/hold`);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.status).toBe('held');

    const loading = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/loading`, {
      order: 'SO-31',
      dock: 'Dock 2',
    });
    expect(loading.status, JSON.stringify(loading.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/loading/${loading.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const spare = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/spare-requests`, {
      part: 'Oak hinge',
      qty: '4',
    });
    expect(spare.status, JSON.stringify(spare.body)).toBe(201);
    const requested = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/spare-requests/${spare.body.id}/request`);
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(requested.body.status).toBe('requested');

    const cash = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/cash-counts`, {
      register: 'Till 2',
      counted: '1240',
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const counted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/cash-counts/${cash.body.id}/count`);
    expect(counted.status, JSON.stringify(counted.body)).toBe(200);
    expect(counted.body.status).toBe('counted');

    const lookbook = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/lookbooks`, {
      name: 'Winter oak',
      collection: 'Living room',
    });
    expect(lookbook.status, JSON.stringify(lookbook.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/lookbooks/${lookbook.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const uniform = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/uniforms`, {
      employee: 'Priya Shah',
      size: 'M',
    });
    expect(uniform.status, JSON.stringify(uniform.body)).toBe(201);
    const issuedUniform = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/uniforms/${uniform.body.id}/issue`);
    expect(issuedUniform.status, JSON.stringify(issuedUniform.body)).toBe(200);
    expect(issuedUniform.body.status).toBe('issued');

    const parking = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/parking`, {
      item: 'Checkout copy',
      note: 'Revisit after legal',
    });
    expect(parking.status, JSON.stringify(parking.body)).toBe(201);
    const parked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/parking/${parking.body.id}/park`);
    expect(parked.status, JSON.stringify(parked.body)).toBe(200);
    expect(parked.body.status).toBe('parked');

    const annotation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/annotations`, {
      report: 'Close rate',
      note: 'Win rate dipped after holidays',
    });
    expect(annotation.status, JSON.stringify(annotation.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/annotations/${annotation.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');
  });
});
