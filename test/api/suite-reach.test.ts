import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'crm'), ($1, 'svc') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite reach', () => {
  it('runs PDF studio, webinars, academy, lead channels, status pages, IT desk, and uptime', async () => {
    const pdf = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/pdf`, { title: 'Q4 one-pager' });
    expect(pdf.status, JSON.stringify(pdf.body)).toBe(201);
    const page = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/pdf/${pdf.body.id}/pages`, {
      title: 'Offer',
      body: 'Scope and price.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const publishedPdf = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/pdf/${pdf.body.id}/publish`);
    expect(publishedPdf.status, JSON.stringify(publishedPdf.body)).toBe(200);
    const publicPdf = await h.as(h.admin).get(`/api/v1/public/suite/pdf/${h.workspaceId}/${publishedPdf.body.slug}`);
    expect(publicPdf.status, JSON.stringify(publicPdf.body)).toBe(200);
    expect(publicPdf.body.title).toBe('Q4 one-pager');

    const webinar = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/webinars`, {
      name: 'Launch briefing',
      startsAt: '2026-12-28T10:00:00.000Z',
      body: 'What ships this quarter.',
    });
    expect(webinar.status, JSON.stringify(webinar.body)).toBe(201);
    const publishedWebinar = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/webinars/${webinar.body.id}/publish`);
    expect(publishedWebinar.status, JSON.stringify(publishedWebinar.body)).toBe(200);
    const registered = await h.as(h.admin).post(`/api/v1/public/suite/webinar/${h.workspaceId}/${publishedWebinar.body.slug}`, {
      name: 'Asha',
      email: 'asha@holqen.example',
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);

    const course = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/academy`, {
      name: 'Customer onboarding',
      audience: 'customers',
      body: 'Start here.',
    });
    expect(course.status, JSON.stringify(course.body)).toBe(201);
    const publishedCourse = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/academy/${course.body.id}/publish`);
    expect(publishedCourse.status, JSON.stringify(publishedCourse.body)).toBe(200);
    const enrolled = await h.as(h.admin).post(`/api/v1/public/suite/academy/${h.workspaceId}/${publishedCourse.body.slug}`, {
      name: 'Ravi',
      email: 'ravi@holqen.example',
    });
    expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(201);

    const channel = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/channels`, {
      name: 'Search ads',
      source: 'ads',
    });
    expect(channel.status, JSON.stringify(channel.body)).toBe(201);
    const synced = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/channels/${channel.body.id}/sync`);
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    expect(synced.body.importedCount).toBe(1);

    const status = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/status`, {
      name: 'Holqen status',
      headline: 'All systems operational',
    });
    expect(status.status, JSON.stringify(status.body)).toBe(201);
    const incident = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/status/${status.body.id}/incidents`, {
      title: 'Mail delay',
      body: 'Outbound mail is queued.',
    });
    expect(incident.status, JSON.stringify(incident.body)).toBe(201);
    const publishedStatus = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/status/${status.body.id}/publish`);
    expect(publishedStatus.status, JSON.stringify(publishedStatus.body)).toBe(200);
    const publicStatus = await h.as(h.admin).get(`/api/v1/public/suite/status/${h.workspaceId}/${publishedStatus.body.slug}`);
    expect(publicStatus.status, JSON.stringify(publicStatus.body)).toBe(200);
    expect(publicStatus.body.headline).toBe('Mail delay');
    const resolved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/status/incidents/${incident.body.id}/status`, {
      status: 'resolved',
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);

    const ticket = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/it`, {
      title: 'Laptop setup',
      requester: 'Asha',
      body: 'Need a new laptop.',
      priority: 'high',
    });
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);
    const started = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/it/${ticket.body.id}/status`, {
      status: 'in_progress',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.status).toBe('in_progress');

    const monitor = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/uptime`, {
      name: 'App',
      target: 'app.holqen.example',
    });
    expect(monitor.status, JSON.stringify(monitor.body)).toBe(201);
    const checked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/uptime/${monitor.body.id}/check`, {
      status: 'up',
    });
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);
    expect(checked.body.status).toBe('up');
  });
});
