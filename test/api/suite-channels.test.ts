import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'svc'), ($1, 'peo'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite channels', () => {
  it('publishes a social post, registers for an event, and records a contract', async () => {
    const channel = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/social/channels`, {
      name: 'Holqen LinkedIn',
      network: 'linkedin',
      handle: 'holqen',
    });
    expect(channel.status, JSON.stringify(channel.body)).toBe(201);
    const post = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/social/posts`, {
      channelId: channel.body.id,
      body: 'Launch week',
    });
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/social/posts/${post.body.id}/publish`);
    expect(published.status).toBe(200);

    const event = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/events`, {
      name: 'Launch webinar',
      slug: 'launch-webinar',
      kind: 'webinar',
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      published: true,
    });
    expect(event.status, JSON.stringify(event.body)).toBe(201);
    const registered = await h.anon.post(`/api/v1/public/suite/events/${h.workspaceId}/launch-webinar`, {
      name: 'Asha Rao',
      email: 'asha@example.com',
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);

    const contract = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/legal-contracts`, {
      title: 'MSA',
      counterparty: 'Northwind',
      body: 'Services agreement',
    });
    expect(contract.status, JSON.stringify(contract.body)).toBe(201);
  });

  it('creates a mailbox message, room, table row, call, assist session, and usage meter', async () => {
    const mail = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/mailbox`, {
      toAddress: 'ops@example.com',
      subject: 'Welcome',
      body: 'Hello',
      folder: 'sent',
    });
    expect(mail.status, JSON.stringify(mail.body)).toBe(201);

    const room = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/rooms`, { name: 'Standup' });
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const publicRoom = await h.anon.get(`/api/v1/public/suite/rooms/${room.body.publicToken}`);
    expect(publicRoom.status).toBe(200);

    const table = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/tables`, {
      name: 'Vendors',
      columns: [{ key: 'name', label: 'Name', type: 'text' }],
    });
    expect(table.status, JSON.stringify(table.body)).toBe(201);
    const row = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/tables/${table.body.id}/rows`, {
      values: { name: 'Acme' },
    });
    expect(row.status, JSON.stringify(row.body)).toBe(201);

    const call = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/calls`, {
      direction: 'inbound',
      caller: 'Asha',
      callee: 'Support',
    });
    expect(call.status, JSON.stringify(call.body)).toBe(201);

    const assist = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/assist`, {
      customerName: 'Asha Rao',
    });
    expect(assist.status, JSON.stringify(assist.body)).toBe(201);
    const publicAssist = await h.anon.get(`/api/v1/public/suite/assist/${assist.body.code}`);
    expect(publicAssist.status).toBe(200);

    const meter = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/usage`, {
      name: 'API calls',
      unit: 'call',
      price: 0.01,
    });
    expect(meter.status, JSON.stringify(meter.body)).toBe(201);
    const usage = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/usage/${meter.body.id}/records`, {
      customerName: 'Northwind',
      quantity: 10,
    });
    expect(usage.status, JSON.stringify(usage.body)).toBe(201);
  });
});
