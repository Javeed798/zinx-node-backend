import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'wrk'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite ridge', () => {
  it('runs customer visits, packing slips, spare parts, till audits, preorders, dock slots, standups, and KPI targets', async () => {
    const visit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/visits`, {
      account: 'Northwind',
      purpose: 'Q4 account visit',
    });
    expect(visit.status, JSON.stringify(visit.body)).toBe(201);
    const completed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/visits/${visit.body.id}/complete`);
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(completed.body.status).toBe('completed');

    const packing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/packing`, {
      document: 'SO-104',
      customer: 'Harbor Metals',
    });
    expect(packing.status, JSON.stringify(packing.body)).toBe(201);
    const packed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/packing/${packing.body.id}/pack`);
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    expect(packed.body.status).toBe('packed');

    const part = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/parts`, {
      ticket: 'TKT-18',
      part: 'Desk lamp spare',
    });
    expect(part.status, JSON.stringify(part.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/parts/${part.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const audit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/audits`, {
      register: 'Till 2',
      note: 'Drawer short 200',
    });
    expect(audit.status, JSON.stringify(audit.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/audits/${audit.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');

    const preorder = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/preorders`, {
      customer: 'Asha Rao',
      item: 'Desk lamp',
    });
    expect(preorder.status, JSON.stringify(preorder.body)).toBe(201);
    const confirmed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/preorders/${preorder.body.id}/confirm`);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.status).toBe('confirmed');

    const dock = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/docks`, {
      dock: 'Dock 3',
      window: 'Thu 09:00',
    });
    expect(dock.status, JSON.stringify(dock.body)).toBe(201);
    const booked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/docks/${dock.body.id}/book`);
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(booked.body.status).toBe('booked');

    const standup = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/standups`, {
      team: 'Sprint 14',
      note: 'Line 2 still blocked',
    });
    expect(standup.status, JSON.stringify(standup.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/standups/${standup.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const target = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/targets`, {
      metric: 'Win rate',
      target: '32%',
    });
    expect(target.status, JSON.stringify(target.body)).toBe(201);
    const live = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/targets/${target.body.id}/live`);
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(live.body.status).toBe('live');
  });
});
