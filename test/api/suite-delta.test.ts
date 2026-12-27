import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'mfg'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite delta', () => {
  it('runs win-backs, customer pickups, after-hours notes, float requests, waitlists, putaway exceptions, tool calibration, and vendor advances', async () => {
    const winBack = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/win-backs`, {
      account: 'Northwind',
      offer: 'Two months free on renewal',
    });
    expect(winBack.status, JSON.stringify(winBack.body)).toBe(201);
    const offered = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/win-backs/${winBack.body.id}/offer`);
    expect(offered.status, JSON.stringify(offered.body)).toBe(200);
    expect(offered.body.status).toBe('offered');

    const pickup = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pickups`, {
      order: 'SO-31',
      slot: 'Sat 10:00-12:00',
    });
    expect(pickup.status, JSON.stringify(pickup.body)).toBe(201);
    const scheduled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pickups/${pickup.body.id}/schedule`);
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
    expect(scheduled.body.status).toBe('scheduled');

    const afterHours = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/after-hours`, {
      ticket: 'TCK-88',
      note: 'Router recovered overnight',
    });
    expect(afterHours.status, JSON.stringify(afterHours.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/after-hours/${afterHours.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const float = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/floats`, {
      register: 'Till 2',
      amount: '200',
    });
    expect(float.status, JSON.stringify(float.body)).toBe(201);
    const requested = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/floats/${float.body.id}/request`);
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(requested.body.status).toBe('requested');

    const waitlist = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/waitlists`, {
      product: 'Oak shelf',
      customer: 'Priya Shah',
    });
    expect(waitlist.status, JSON.stringify(waitlist.body)).toBe(201);
    const waitlisted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/waitlists/${waitlist.body.id}/waitlist`);
    expect(waitlisted.status, JSON.stringify(waitlisted.body)).toBe(200);
    expect(waitlisted.body.status).toBe('waitlisted');

    const putaway = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/putaway-exceptions`, {
      bin: 'A-12',
      issue: 'Bin already full',
    });
    expect(putaway.status, JSON.stringify(putaway.body)).toBe(201);
    const loggedPutaway = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/putaway-exceptions/${putaway.body.id}/log`);
    expect(loggedPutaway.status, JSON.stringify(loggedPutaway.body)).toBe(200);
    expect(loggedPutaway.body.status).toBe('logged');

    const calibration = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/calibration`, {
      tool: 'Torque wrench 4',
      due: '2026-12-31',
    });
    expect(calibration.status, JSON.stringify(calibration.body)).toBe(201);
    const calibrated = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/calibration/${calibration.body.id}/calibrate`);
    expect(calibrated.status, JSON.stringify(calibrated.body)).toBe(200);
    expect(calibrated.body.status).toBe('calibrated');

    const advance = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/advances`, {
      vendor: 'Oak mill',
      amount: '1500',
    });
    expect(advance.status, JSON.stringify(advance.body)).toBe(201);
    const paid = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/advances/${advance.body.id}/pay`);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.status).toBe('paid');
  });
});
