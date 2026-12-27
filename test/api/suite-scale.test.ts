import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'mfg'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite scale', () => {
  it('runs signals, deal rooms, tags, holds, carts, quarantine, instructions, and schedules', async () => {
    const signal = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/signals`, {
      account: 'Northwind',
      signal: 'Visited pricing page',
    });
    expect(signal.status, JSON.stringify(signal.body)).toBe(201);
    const tracked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/signals/${signal.body.id}/track`);
    expect(tracked.status, JSON.stringify(tracked.body)).toBe(200);
    expect(tracked.body.status).toBe('tracked');

    const room = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/deal-rooms`, {
      name: 'Northwind renewal',
      brief: 'Shared proposal pack',
    });
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const opened = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/deal-rooms/${room.body.id}/open`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.status).toBe('open');

    const tag = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/tags`, {
      name: 'billing',
      note: 'Finance follow-up',
    });
    expect(tag.status, JSON.stringify(tag.body)).toBe(201);
    const liveTag = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/tags/${tag.body.id}/activate`);
    expect(liveTag.status, JSON.stringify(liveTag.body)).toBe(200);
    expect(liveTag.body.status).toBe('live');

    const hold = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/holds`, {
      code: 'HOLD-12',
      items: 'Desk lamp · 2',
    });
    expect(hold.status, JSON.stringify(hold.body)).toBe(201);
    const parked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/holds/${hold.body.id}/park`);
    expect(parked.status, JSON.stringify(parked.body)).toBe(200);
    expect(parked.body.status).toBe('parked');

    const cart = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/carts`, {
      email: 'mira@example.com',
      items: 'Desk lamp',
    });
    expect(cart.status, JSON.stringify(cart.body)).toBe(201);
    const followed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/carts/${cart.body.id}/follow`);
    expect(followed.status, JSON.stringify(followed.body)).toBe(200);
    expect(followed.body.status).toBe('followed');

    const quarantine = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/quarantine`, {
      sku: 'PUMP-100',
      reason: 'Damaged crate',
    });
    expect(quarantine.status, JSON.stringify(quarantine.body)).toBe(201);
    const held = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/quarantine/${quarantine.body.id}/hold`);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.status).toBe('held');

    const instruction = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/instructions`, {
      name: 'Pump assembly',
      steps: 'Torque to 18 Nm',
    });
    expect(instruction.status, JSON.stringify(instruction.body)).toBe(201);
    const liveInstruction = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/instructions/${instruction.body.id}/publish`);
    expect(liveInstruction.status, JSON.stringify(liveInstruction.body)).toBe(200);
    expect(liveInstruction.body.status).toBe('live');

    const schedule = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/schedules`, {
      name: 'Weekly pipeline',
      cadence: 'Monday 09:00',
    });
    expect(schedule.status, JSON.stringify(schedule.body)).toBe(201);
    const liveSchedule = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/schedules/${schedule.body.id}/activate`);
    expect(liveSchedule.status, JSON.stringify(liveSchedule.body)).toBe(200);
    expect(liveSchedule.body.status).toBe('live');
  });
});
