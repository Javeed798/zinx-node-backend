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

describe('suite dune', () => {
  it('runs case studies, proof of delivery, incidents, till exchanges, store credit, inbound QC, andon, and refunds', async () => {
    const study = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/case-studies`, {
      account: 'Northwind',
      title: 'Cut close time',
    });
    expect(study.status, JSON.stringify(study.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/case-studies/${study.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const pod = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pods`, {
      delivery: 'DL-19',
      signer: 'Priya Shah',
    });
    expect(pod.status, JSON.stringify(pod.body)).toBe(201);
    const signed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/pods/${pod.body.id}/sign`);
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.status).toBe('signed');

    const incident = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/incidents`, {
      ticket: 'TKT-24',
      impact: 'Checkout down',
    });
    expect(incident.status, JSON.stringify(incident.body)).toBe(201);
    const opened = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/incidents/${incident.body.id}/open`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.status).toBe('opened');

    const exchange = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/exchanges`, {
      register: 'Till 2',
      receipt: 'R-442',
    });
    expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
    const exchanged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/exchanges/${exchange.body.id}/exchange`);
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    expect(exchanged.body.status).toBe('exchanged');

    const credit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/credit`, {
      customer: 'Meera Iyer',
      amount: '1500',
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/credit/${credit.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const qc = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/inbound-qc`, {
      receipt: 'GRN-22',
      finding: 'Seal intact',
    });
    expect(qc.status, JSON.stringify(qc.body)).toBe(201);
    const passed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/inbound-qc/${qc.body.id}/pass`);
    expect(passed.status, JSON.stringify(passed.body)).toBe(200);
    expect(passed.body.status).toBe('passed');

    const andon = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/andon`, {
      line: 'Line 2',
      reason: 'Hopper empty',
    });
    expect(andon.status, JSON.stringify(andon.body)).toBe(201);
    const raised = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/andon/${andon.body.id}/raise`);
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.status).toBe('raised');

    const refund = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/refunds`, {
      payment: 'PAY-89',
      amount: '800',
    });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);
    const refunded = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/refunds/${refund.body.id}/refund`);
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(200);
    expect(refunded.body.status).toBe('refunded');
  });
});
