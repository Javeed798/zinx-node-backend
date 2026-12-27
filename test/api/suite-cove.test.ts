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

describe('suite cove', () => {
  it('runs customer references, invoice disputes, known errors, till voids, gift registries, lot recalls, line clearance, and chargebacks', async () => {
    const reference = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/references`, {
      account: 'Northwind',
      contact: 'Priya Shah',
    });
    expect(reference.status, JSON.stringify(reference.body)).toBe(201);
    const confirmed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/references/${reference.body.id}/confirm`);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.status).toBe('confirmed');

    const dispute = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/disputes`, {
      invoice: 'INV-502',
      reason: 'Short shipment',
    });
    expect(dispute.status, JSON.stringify(dispute.body)).toBe(201);
    const filed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/disputes/${dispute.body.id}/file`);
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    expect(filed.body.status).toBe('filed');

    const known = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/known-errors`, {
      ticket: 'TKT-23',
      workaround: 'Restart lamp service',
    });
    expect(known.status, JSON.stringify(known.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/known-errors/${known.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const tillVoid = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/voids`, {
      register: 'Till 2',
      receipt: 'R-441',
    });
    expect(tillVoid.status, JSON.stringify(tillVoid.body)).toBe(201);
    const voided = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/voids/${tillVoid.body.id}/void`);
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.status).toBe('voided');

    const registry = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/registries`, {
      customer: 'Meera Iyer',
      event: 'Wedding',
    });
    expect(registry.status, JSON.stringify(registry.body)).toBe(201);
    const listed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/registries/${registry.body.id}/list`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.status).toBe('listed');

    const recall = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/recalls`, {
      lot: 'LOT-19',
      reason: 'Seal leak',
    });
    expect(recall.status, JSON.stringify(recall.body)).toBe(201);
    const recalled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/recalls/${recall.body.id}/recall`);
    expect(recalled.status, JSON.stringify(recalled.body)).toBe(200);
    expect(recalled.body.status).toBe('recalled');

    const clearance = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/clearance`, {
      line: 'Line 2',
      note: 'Night shift start',
    });
    expect(clearance.status, JSON.stringify(clearance.body)).toBe(201);
    const cleared = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/clearance/${clearance.body.id}/clear`);
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.status).toBe('cleared');

    const chargeback = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/chargebacks`, {
      payment: 'PAY-88',
      reason: 'Card dispute',
    });
    expect(chargeback.status, JSON.stringify(chargeback.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/chargebacks/${chargeback.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');
  });
});
