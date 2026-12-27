import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'wrk'), ($1, 'peo'), ($1, 'ins'), ($1, 'scm'), ($1, 'mfg'), ($1, 'shp') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite shoal', () => {
  it('runs IoT, embedded BI, care plans, van stock, partner fulfillment, marketplace, privileged access, phishing, and backups', async () => {
    const iot = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/iot`, {
      asset: 'Mixer 1',
      reading: '42 C',
    });
    expect(iot.status, JSON.stringify(iot.body)).toBe(201);
    const connected = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/iot/${iot.body.id}/connect`);
    expect(connected.status, JSON.stringify(connected.body)).toBe(200);
    expect(connected.body.status).toBe('connected');

    const embedded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/embedded`, {
      board: 'Orders board',
      source: 'Storefront',
    });
    expect(embedded.status, JSON.stringify(embedded.body)).toBe(201);
    const boarded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/embedded/${embedded.body.id}/embed`);
    expect(boarded.status, JSON.stringify(boarded.body)).toBe(200);
    expect(boarded.body.status).toBe('embedded');

    const care = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/care-plans`, {
      patient: 'Asha Rao',
      plan: 'Follow-up visit',
    });
    expect(care.status, JSON.stringify(care.body)).toBe(201);
    const activated = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/care-plans/${care.body.id}/activate`);
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    expect(activated.body.status).toBe('activated');

    const van = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/van-stock`, {
      van: 'Van 4',
      item: 'Spare filters',
    });
    expect(van.status, JSON.stringify(van.body)).toBe(201);
    const stocked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/van-stock/${van.body.id}/stock`);
    expect(stocked.status, JSON.stringify(stocked.body)).toBe(200);
    expect(stocked.body.status).toBe('stocked');

    const partner = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/partner-fulfillment`, {
      partner: 'North 3PL',
      orderRef: 'SO-441',
    });
    expect(partner.status, JSON.stringify(partner.body)).toBe(201);
    const handed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/partner-fulfillment/${partner.body.id}/hand-off`);
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    expect(handed.body.status).toBe('handed');

    const listing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/marketplace`, {
      channel: 'Marketplace',
      listing: 'Oak stool',
    });
    expect(listing.status, JSON.stringify(listing.body)).toBe(201);
    const listed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/marketplace/${listing.body.id}/list`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.status).toBe('listed');

    const privilege = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/privileged-access`, {
      person: 'Priya Shah',
      privilege: 'Finance admin',
    });
    expect(privilege.status, JSON.stringify(privilege.body)).toBe(201);
    const granted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/privileged-access/${privilege.body.id}/grant`);
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(granted.body.status).toBe('granted');

    const phishing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/phishing`, {
      campaign: 'Q4 awareness',
      audience: 'Staff',
    });
    expect(phishing.status, JSON.stringify(phishing.body)).toBe(201);
    const recorded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/phishing/${phishing.body.id}/record`);
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.status).toBe('recorded');

    const backup = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/backups`, {
      dataset: 'Workspace files',
      target: 'Nightly vault',
    });
    expect(backup.status, JSON.stringify(backup.body)).toBe(201);
    const restored = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/backups/${backup.body.id}/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.status).toBe('restored');
  });
});
