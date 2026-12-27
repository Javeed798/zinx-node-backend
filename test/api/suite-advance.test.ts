import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'wrk'), ($1, 'svc'), ($1, 'fin'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite advance', () => {
  it('runs custom fields, email log, scheduler, saved reports, forms, retainers, retention, and playbooks', async () => {
    const field = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/fields`, {
      name: 'Renewal owner',
      entity: 'deal',
      kind: 'text',
    });
    expect(field.status, JSON.stringify(field.body)).toBe(201);
    const fieldLive = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/fields/${field.body.id}/activate`);
    expect(fieldLive.status, JSON.stringify(fieldLive.body)).toBe(200);
    expect(fieldLive.body.status).toBe('live');

    const email = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/emails`, {
      contact: 'Northwind',
      direction: 'outbound',
      subject: 'Renewal quote sent',
    });
    expect(email.status, JSON.stringify(email.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/emails/${email.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const slot = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/scheduler`, {
      contact: 'Northwind',
      slot: 'Tue 10:00',
      minutes: 30,
    });
    expect(slot.status, JSON.stringify(slot.body)).toBe(201);
    const booked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/scheduler/${slot.body.id}/book`);
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(booked.body.status).toBe('booked');

    const report = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/saved-reports`, {
      name: 'Open renewals',
      source: 'deals',
      metric: 'count',
    });
    expect(report.status, JSON.stringify(report.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/saved-reports/${report.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const form = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/forms`, {
      name: 'Desk intake',
      fields: 'Name, request, due date',
    });
    expect(form.status, JSON.stringify(form.body)).toBe(201);
    const formLive = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/forms/${form.body.id}/publish`);
    expect(formLive.status, JSON.stringify(formLive.body)).toBe(200);
    expect(formLive.body.status).toBe('published');

    const retainer = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/retainers`, {
      customer: 'Contoso',
      amount: 25000,
    });
    expect(retainer.status, JSON.stringify(retainer.body)).toBe(201);
    const received = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/retainers/${retainer.body.id}/receive`);
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(received.body.status).toBe('received');

    const retention = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/retention`, {
      name: 'Q4 support',
      rate: 92,
    });
    expect(retention.status, JSON.stringify(retention.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/retention/${retention.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');

    const playbook = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/playbooks`, {
      name: 'Password reset',
      body: 'Confirm identity, reset access, and log the ticket.',
    });
    expect(playbook.status, JSON.stringify(playbook.body)).toBe(201);
    const ready = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/playbooks/${playbook.body.id}/ready`);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.status).toBe('ready');
  });
});
