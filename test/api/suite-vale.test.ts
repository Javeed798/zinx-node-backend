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

describe('suite vale', () => {
  it('runs buying committee, proformas, problem records, cash drops, gift wraps, consignments, changeovers, and write-offs', async () => {
    const committee = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/committee`, {
      account: 'Northwind',
      member: 'Priya Shah',
    });
    expect(committee.status, JSON.stringify(committee.body)).toBe(201);
    const confirmed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/committee/${committee.body.id}/confirm`);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.status).toBe('confirmed');

    const proforma = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/proformas`, {
      customer: 'Harbor Metals',
      amount: '18400',
    });
    expect(proforma.status, JSON.stringify(proforma.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/proformas/${proforma.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const problem = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/problems`, {
      ticket: 'TKT-21',
      cause: 'Lamp driver overheated',
    });
    expect(problem.status, JSON.stringify(problem.body)).toBe(201);
    const resolved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/problems/${problem.body.id}/resolve`);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.status).toBe('resolved');

    const drop = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/drops`, {
      register: 'Till 2',
      amount: '5000',
    });
    expect(drop.status, JSON.stringify(drop.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/drops/${drop.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const wrap = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/wraps`, {
      document: 'SO-88',
      wrap: 'Kraft paper',
    });
    expect(wrap.status, JSON.stringify(wrap.body)).toBe(201);
    const wrapped = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/wraps/${wrap.body.id}/wrap`);
    expect(wrapped.status, JSON.stringify(wrapped.body)).toBe(200);
    expect(wrapped.body.status).toBe('wrapped');

    const consignment = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/consignments`, {
      vendor: 'Pune Metals',
      item: 'Lamp housing',
    });
    expect(consignment.status, JSON.stringify(consignment.body)).toBe(201);
    const received = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/consignments/${consignment.body.id}/receive`);
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(received.body.status).toBe('received');

    const changeover = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/changeovers`, {
      line: 'Line 2',
      note: 'Switch to brass fittings',
    });
    expect(changeover.status, JSON.stringify(changeover.body)).toBe(201);
    const completed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/changeovers/${changeover.body.id}/complete`);
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(completed.body.status).toBe('completed');

    const writeoff = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/writeoffs`, {
      invoice: 'INV-441',
      reason: 'Uncollectable balance',
    });
    expect(writeoff.status, JSON.stringify(writeoff.body)).toBe(201);
    const postedWriteoff = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/writeoffs/${writeoff.body.id}/post`);
    expect(postedWriteoff.status, JSON.stringify(postedWriteoff.body)).toBe(200);
    expect(postedWriteoff.body.status).toBe('posted');
  });
});
