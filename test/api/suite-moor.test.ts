import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'peo'), ($1, 'wrk'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite moor', () => {
  it('runs customer advocates, debit notes, change records, no-sales, gift notes, allowances, checkpoints, and anomalies', async () => {
    const advocate = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/advocates`, {
      account: 'Northwind',
      advocate: 'Priya Shah',
    });
    expect(advocate.status, JSON.stringify(advocate.body)).toBe(201);
    const listed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/advocates/${advocate.body.id}/list`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.status).toBe('listed');

    const debit = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/debits`, {
      customer: 'Harbor Metals',
      amount: '1200',
    });
    expect(debit.status, JSON.stringify(debit.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/debits/${debit.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const change = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/changes`, {
      ticket: 'TKT-22',
      detail: 'Swap lamp driver',
    });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    const approved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/changes/${change.body.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');

    const nosale = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/nosales`, {
      register: 'Till 2',
      reason: 'Cash count',
    });
    expect(nosale.status, JSON.stringify(nosale.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/nosales/${nosale.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const note = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/notes`, {
      document: 'SO-91',
      note: 'Happy birthday',
    });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const attached = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/notes/${note.body.id}/attach`);
    expect(attached.status, JSON.stringify(attached.body)).toBe(200);
    expect(attached.body.status).toBe('attached');

    const allowance = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/allowances`, {
      employee: 'Javeed Sharif',
      amount: '2500',
    });
    expect(allowance.status, JSON.stringify(allowance.body)).toBe(201);
    const approvedAllowance = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/allowances/${allowance.body.id}/approve`);
    expect(approvedAllowance.status, JSON.stringify(approvedAllowance.body)).toBe(200);
    expect(approvedAllowance.body.status).toBe('approved');

    const checkpoint = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/checkpoints`, {
      project: 'Sprint 14',
      note: 'Line 2 ready',
    });
    expect(checkpoint.status, JSON.stringify(checkpoint.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/checkpoints/${checkpoint.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');

    const anomaly = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/anomalies`, {
      metric: 'Win rate',
      note: 'Dropped 6 points',
    });
    expect(anomaly.status, JSON.stringify(anomaly.body)).toBe(201);
    const flagged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/anomalies/${anomaly.body.id}/flag`);
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(200);
    expect(flagged.body.status).toBe('flagged');
  });
});
