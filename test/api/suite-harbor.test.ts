import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'mfg'), ($1, 'svc'), ($1, 'wrk') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite harbor', () => {
  it('runs referrals, samples, till discounts, restock alerts, advance notices, tooling, loaners, and retrospectives', async () => {
    const referral = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/referrals`, {
      customer: 'Asha Rao',
      reward: 'Store credit 500',
    });
    expect(referral.status, JSON.stringify(referral.body)).toBe(201);
    const liveReferral = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/referrals/${referral.body.id}/activate`);
    expect(liveReferral.status, JSON.stringify(liveReferral.body)).toBe(200);
    expect(liveReferral.body.status).toBe('live');

    const sample = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/samples`, {
      recipient: 'Northwind',
      item: 'Desk lamp',
    });
    expect(sample.status, JSON.stringify(sample.body)).toBe(201);
    const shipped = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/samples/${sample.body.id}/ship`);
    expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
    expect(shipped.body.status).toBe('shipped');

    const discount = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/discounts`, {
      name: 'Staff 10',
      amount: '10%',
    });
    expect(discount.status, JSON.stringify(discount.body)).toBe(201);
    const liveDiscount = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/discounts/${discount.body.id}/activate`);
    expect(liveDiscount.status, JSON.stringify(liveDiscount.body)).toBe(200);
    expect(liveDiscount.body.status).toBe('live');

    const restock = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/restock`, {
      sku: 'LAMP-01',
      customer: 'Mira Shah',
    });
    expect(restock.status, JSON.stringify(restock.body)).toBe(201);
    const notified = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/restock/${restock.body.id}/notify`);
    expect(notified.status, JSON.stringify(notified.body)).toBe(200);
    expect(notified.body.status).toBe('notified');

    const asn = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/asn`, {
      vendor: 'Harbor Metals',
      window: 'Thu 14:00',
    });
    expect(asn.status, JSON.stringify(asn.body)).toBe(201);
    const received = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/asn/${asn.body.id}/receive`);
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(received.body.status).toBe('received');

    const tooling = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/tooling`, {
      tool: 'Torque driver',
      workCenter: 'Assembly A',
    });
    expect(tooling.status, JSON.stringify(tooling.body)).toBe(201);
    const issuedTool = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/tooling/${tooling.body.id}/issue`);
    expect(issuedTool.status, JSON.stringify(issuedTool.body)).toBe(200);
    expect(issuedTool.body.status).toBe('issued');

    const loaner = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/loaners`, {
      customer: 'Mira Shah',
      unit: 'Lamp spare',
    });
    expect(loaner.status, JSON.stringify(loaner.body)).toBe(201);
    const issuedLoaner = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/loaners/${loaner.body.id}/issue`);
    expect(issuedLoaner.status, JSON.stringify(issuedLoaner.body)).toBe(200);
    expect(issuedLoaner.body.status).toBe('issued');

    const retrospective = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/retrospectives`, {
      sprint: 'Sprint 14',
      note: 'Keep Friday freeze',
    });
    expect(retrospective.status, JSON.stringify(retrospective.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/retrospectives/${retrospective.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');
  });
});
