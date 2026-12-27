import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'pos'), ($1, 'shp'), ($1, 'svc'), ($1, 'mfg'), ($1, 'ins'), ($1, 'wrk'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite relay', () => {
  it('runs win/loss, till returns, bundles, appointments, rework, comments, decisions, and replenishments', async () => {
    const reason = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/win-loss`, {
      deal: 'Northwind renewal',
      reason: 'Won on service coverage',
    });
    expect(reason.status, JSON.stringify(reason.body)).toBe(201);
    const liveReason = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/win-loss/${reason.body.id}/activate`);
    expect(liveReason.status, JSON.stringify(liveReason.body)).toBe(200);
    expect(liveReason.body.status).toBe('live');

    const tillReturn = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/returns`, {
      receipt: 'R-91',
      item: 'Desk lamp',
    });
    expect(tillReturn.status, JSON.stringify(tillReturn.body)).toBe(201);
    const refunded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/returns/${tillReturn.body.id}/refund`);
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(200);
    expect(refunded.body.status).toBe('refunded');

    const bundle = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/bundles`, {
      name: 'Desk starter',
      items: 'Desk lamp · Notebook',
    });
    expect(bundle.status, JSON.stringify(bundle.body)).toBe(201);
    const liveBundle = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/bundles/${bundle.body.id}/publish`);
    expect(liveBundle.status, JSON.stringify(liveBundle.body)).toBe(200);
    expect(liveBundle.body.status).toBe('live');

    const appointment = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/appointments`, {
      customer: 'Mira Shah',
      slot: 'Tue 10:00',
    });
    expect(appointment.status, JSON.stringify(appointment.body)).toBe(201);
    const booked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/appointments/${appointment.body.id}/book`);
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(booked.body.status).toBe('booked');

    const rework = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/rework`, {
      workOrder: 'WO-204',
      note: 'Re-torque housing',
    });
    expect(rework.status, JSON.stringify(rework.body)).toBe(201);
    const released = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/rework/${rework.body.id}/release`);
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.status).toBe('released');

    const comment = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/comments`, {
      report: 'Weekly pipeline',
      note: 'North region slipped',
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/comments/${comment.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const decision = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/decisions`, {
      title: 'Ship Friday',
      outcome: 'Keep Monday buffer',
    });
    expect(decision.status, JSON.stringify(decision.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/decisions/${decision.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const replenishment = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/replenishments`, {
      floatName: 'Front desk float',
      amount: '1500',
    });
    expect(replenishment.status, JSON.stringify(replenishment.body)).toBe(201);
    const postedFloat = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/replenishments/${replenishment.body.id}/post`);
    expect(postedFloat.status, JSON.stringify(postedFloat.body)).toBe(200);
    expect(postedFloat.body.status).toBe('posted');
  });
});
