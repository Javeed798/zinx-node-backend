import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'mfg'), ($1, 'fin'), ($1, 'peo') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite beacon', () => {
  it('runs account reviews, credit holds, layaway, pickup, pallets, handover, deposits, and mileage', async () => {
    const review = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/reviews`, {
      account: 'Northwind',
      period: 'Q4',
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    const closedReview = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/reviews/${review.body.id}/close`);
    expect(closedReview.status, JSON.stringify(closedReview.body)).toBe(200);
    expect(closedReview.body.status).toBe('closed');

    const hold = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/holds`, {
      customer: 'Harbor Metals',
      reason: 'Past due 30 days',
    });
    expect(hold.status, JSON.stringify(hold.body)).toBe(201);
    const held = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/holds/${hold.body.id}/hold`);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.status).toBe('held');

    const layaway = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/layaway`, {
      customer: 'Mira Shah',
      item: 'Desk lamp',
    });
    expect(layaway.status, JSON.stringify(layaway.body)).toBe(201);
    const reserved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/layaway/${layaway.body.id}/reserve`);
    expect(reserved.status, JSON.stringify(reserved.body)).toBe(200);
    expect(reserved.body.status).toBe('reserved');

    const pickup = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/pickup`, {
      customer: 'Asha Rao',
      slot: 'Sat 11:00',
    });
    expect(pickup.status, JSON.stringify(pickup.body)).toBe(201);
    const ready = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/pickup/${pickup.body.id}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('ready');

    const pallet = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/pallets`, {
      pallet: 'PLT-18',
      warehouse: 'Pune DC',
    });
    expect(pallet.status, JSON.stringify(pallet.body)).toBe(201);
    const staged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/pallets/${pallet.body.id}/stage`);
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    expect(staged.body.status).toBe('staged');

    const handover = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/handover`, {
      shift: 'Night B',
      note: 'Line 2 still waiting on housings',
    });
    expect(handover.status, JSON.stringify(handover.body)).toBe(201);
    const accepted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/handover/${handover.body.id}/accept`);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.status).toBe('accepted');

    const deposit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/deposits`, {
      account: 'HDFC current',
      amount: '24000',
    });
    expect(deposit.status, JSON.stringify(deposit.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/deposits/${deposit.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const mileage = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/mileage`, {
      employee: 'Javeed Sharif',
      distance: '18 km',
    });
    expect(mileage.status, JSON.stringify(mileage.body)).toBe(201);
    const approved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/mileage/${mileage.body.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');
  });
});
