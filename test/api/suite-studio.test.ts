import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'svc'), ($1, 'ins'), ($1, 'aut') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite studio', () => {
  it('runs app studio, mail delivery, SMS, data prep, process studio, on-call, and quality', async () => {
    const app = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/apps`, {
      name: 'Partner intake',
      body: 'Tell us how we can help.',
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const field = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/apps/${app.body.id}/fields`, {
      label: 'Company',
      kind: 'text',
      required: true,
    });
    expect(field.status, JSON.stringify(field.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/apps/${app.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const publicApp = await h.as(h.admin).get(`/api/v1/public/suite/apps/${h.workspaceId}/${published.body.slug}`);
    expect(publicApp.status, JSON.stringify(publicApp.body)).toBe(200);
    const submitted = await h.as(h.admin).post(`/api/v1/public/suite/apps/${h.workspaceId}/${published.body.slug}`, {
      name: 'Asha',
      email: 'asha@holqen.example',
      answers: { [field.body.id]: 'Holqen' },
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);

    const mail = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/mail-delivery`, {
      recipient: 'billing@holqen.example',
      subject: 'Invoice ready',
    });
    expect(mail.status, JSON.stringify(mail.body)).toBe(201);
    const delivered = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/mail-delivery/${mail.body.id}/status`, {
      status: 'delivered',
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.status).toBe('delivered');

    const sms = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/sms`, {
      name: 'Holiday reminder',
      body: 'Year-end pricing ends Friday.',
      audience: 'customers',
    });
    expect(sms.status, JSON.stringify(sms.body)).toBe(201);
    const queued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/sms/${sms.body.id}/status`, { status: 'queued' });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    const sent = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/sms/${sms.body.id}/status`, { status: 'sent' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);

    const prep = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/prep`, {
      name: 'Lead cleanup',
      source: 'csv',
      rowsIn: 12,
    });
    expect(prep.status, JSON.stringify(prep.body)).toBe(201);
    const ran = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/prep/${prep.body.id}/run`);
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    expect(ran.body.rowsOut).toBe(12);

    const process = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/automations/processes`, { name: 'Vendor onboarding' });
    expect(process.status, JSON.stringify(process.body)).toBe(201);
    const stage = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/automations/processes/${process.body.id}/stages`, { name: 'Review' });
    expect(stage.status, JSON.stringify(stage.body)).toBe(201);
    await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/automations/processes/${process.body.id}/stages`, { name: 'Approve' });
    const started = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/automations/processes/${process.body.id}/cases`, {
      title: 'Acme supplies',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const advanced = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/automations/processes/cases/${started.body.id}/advance`);
    expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);

    const rotation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/oncall`, {
      name: 'Night desk',
      owner: 'Asha',
    });
    expect(rotation.status, JSON.stringify(rotation.body)).toBe(201);
    const page = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/oncall/${rotation.body.id}/pages`, {
      summary: 'Mail queue is high',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const acked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/oncall/pages/${page.body.id}/ack`);
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body.status).toBe('acked');

    const review = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/quality`, {
      ticketRef: 'T-1042',
      reviewer: 'Ravi',
      score: 4,
      notes: 'Clear reply.',
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    const closed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/quality/${review.body.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');
  });
});
