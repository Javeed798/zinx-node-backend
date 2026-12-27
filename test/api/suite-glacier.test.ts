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

describe('suite glacier', () => {
  it('runs mutual action plans, pick exceptions, maintenance windows, paid outs, care guides, expiry alerts, batch records, and bank transfers', async () => {
    const plan = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/action-plans`, {
      account: 'Northwind',
      plan: 'Close legal review this week',
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const agreed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/action-plans/${plan.body.id}/agree`);
    expect(agreed.status, JSON.stringify(agreed.body)).toBe(200);
    expect(agreed.body.status).toBe('agreed');

    const pick = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pick-exceptions`, {
      order: 'SO-31',
      shortage: 'Two oak shelves missing',
    });
    expect(pick.status, JSON.stringify(pick.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pick-exceptions/${pick.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const window = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/windows`, {
      asset: 'Core router',
      slot: 'Sat 02:00-04:00',
    });
    expect(window.status, JSON.stringify(window.body)).toBe(201);
    const scheduled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/windows/${window.body.id}/schedule`);
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
    expect(scheduled.body.status).toBe('scheduled');

    const payout = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/payouts`, {
      register: 'Till 2',
      amount: '80',
    });
    expect(payout.status, JSON.stringify(payout.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/payouts/${payout.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const care = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/care`, {
      product: 'Oak shelf',
      care: 'Wipe with a dry cloth',
    });
    expect(care.status, JSON.stringify(care.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/care/${care.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const expiry = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/expiry`, {
      lot: 'LOT-44',
      expiry: '2026-12-31',
    });
    expect(expiry.status, JSON.stringify(expiry.body)).toBe(201);
    const flagged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/expiry/${expiry.body.id}/flag`);
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(200);
    expect(flagged.body.status).toBe('flagged');

    const batch = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/batches`, {
      job: 'JOB-22',
      batch: 'Oak lot A',
    });
    expect(batch.status, JSON.stringify(batch.body)).toBe(201);
    const released = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/batches/${batch.body.id}/release`);
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.status).toBe('released');

    const transfer = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/bank-transfers`, {
      account: 'HDFC current',
      amount: '2500',
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    const sent = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/bank-transfers/${transfer.body.id}/send`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.status).toBe('sent');
  });
});
