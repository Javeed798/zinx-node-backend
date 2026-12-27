import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'peo'), ($1, 'svc'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite retain', () => {
  it('runs bookmarks, audiences, attribution, proposals, renewals, churn, contingent, devices, and scorecards', async () => {
    const bookmark = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/bookmarks`, {
      name: 'Partner portal',
      url: 'https://holqen.example/partner',
      note: 'Shared with vendors.',
    });
    expect(bookmark.status, JSON.stringify(bookmark.body)).toBe(201);

    const audience = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/audiences`, {
      name: 'Year-end buyers',
      kind: 'customers',
      size: 42,
    });
    expect(audience.status, JSON.stringify(audience.body)).toBe(201);

    const attribution = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/attribution`, {
      campaign: 'Holiday offer',
      channel: 'email',
      touches: 8,
    });
    expect(attribution.status, JSON.stringify(attribution.body)).toBe(201);
    const won = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/attribution/${attribution.body.id}/won`);
    expect(won.status, JSON.stringify(won.body)).toBe(200);
    expect(won.body.status).toBe('won');

    const proposal = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/proposals`, {
      title: 'Annual support',
      account: 'Northwind',
      amount: 180000,
    });
    expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);
    const sent = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/proposals/${proposal.body.id}/status`, { status: 'sent' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const accepted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/proposals/${proposal.body.id}/status`, { status: 'accepted' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.status).toBe('accepted');

    const renewal = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/renewals`, {
      account: 'Northwind',
      amount: 180000,
      dueOn: '2027-01-15',
    });
    expect(renewal.status, JSON.stringify(renewal.body)).toBe(201);
    const renewed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/renewals/${renewal.body.id}/renew`);
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
    expect(renewed.body.status).toBe('renewed');

    const churn = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/churn`, {
      account: 'Contoso',
      reason: 'Usage dropped last quarter.',
      risk: 'high',
    });
    expect(churn.status, JSON.stringify(churn.body)).toBe(201);
    const saved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/churn/${churn.body.id}/save`);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.status).toBe('saved');

    const worker = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/contingent`, {
      name: 'Ravi Kumar',
      vendor: 'Fieldforce',
      role: 'Installer',
    });
    expect(worker.status, JSON.stringify(worker.body)).toBe(201);
    const ended = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/contingent/${worker.body.id}/end`);
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.status).toBe('ended');

    const device = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/devices`, {
      name: 'Laptop 14',
      serial: 'HQ-4412',
      owner: 'Asha',
    });
    expect(device.status, JSON.stringify(device.body)).toBe(201);
    const retired = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/devices/${device.body.id}/retire`);
    expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    expect(retired.body.status).toBe('retired');

    const scorecard = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/scorecards`, {
      name: 'Renewal rate',
      metric: 'Renewed accounts',
      target: 20,
    });
    expect(scorecard.status, JSON.stringify(scorecard.body)).toBe(201);
    const recorded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/scorecards/${scorecard.body.id}/record`, { actual: 18 });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.actual).toBe(18);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/scorecards/${scorecard.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');
  });
});
