import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

const crm = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/crm${rest}`;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

describe('growth modules', () => {
  it('publishes a survey and records a public response', async () => {
    const created = await h.as(h.admin).post(crm('/surveys'), {
      name: 'Launch NPS',
      intro: 'Two minutes',
      questions: [{ prompt: 'How likely are you to recommend us?', kind: 'nps', options: [], required: true }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const live = await h.as(h.admin).post(crm(`/surveys/${created.body.id}/live`));
    expect(live.status).toBe(200);
    const token = created.body.publicToken as string;
    const view = await h.anon.get(`/api/v1/public/growth/surveys/${token}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const questionId = view.body.questions[0].id as string;
    const submitted = await h.anon.post(`/api/v1/public/growth/surveys/${token}`, {
      name: 'Asha',
      email: 'asha@example.com',
      answers: [{ questionId, value: '10' }],
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const detail = await h.as(h.admin).get(crm(`/surveys/${created.body.id}`));
    expect(detail.body.nps).toBe(100);
    expect(detail.body.responses.length).toBe(1);
  });

  it('books an open slot and rejects a second booking of the same time', async () => {
    const type = await h.as(h.admin).post(crm('/booking-types'), {
      name: 'Demo call',
      slug: `demo-${Date.now() % 1e5}`,
      durationMinutes: 30,
    });
    expect(type.status, JSON.stringify(type.body)).toBe(201);
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7 || 7));
    const day = date.toISOString().slice(0, 10);
    const slots = await h.anon.get(`/api/v1/public/growth/book/${h.workspaceId}/${type.body.slug}/slots?date=${day}`);
    expect(slots.status, JSON.stringify(slots.body)).toBe(200);
    expect(slots.body.slots.length).toBeGreaterThan(0);
    const startAt = slots.body.slots[0] as string;
    const booked = await h.anon.post(`/api/v1/public/growth/book/${h.workspaceId}/${type.body.slug}`, {
      startAt,
      guestName: 'Ravi',
      guestEmail: 'ravi@example.com',
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const clash = await h.anon.post(`/api/v1/public/growth/book/${h.workspaceId}/${type.body.slug}`, {
      startAt,
      guestName: 'Meera',
      guestEmail: 'meera@example.com',
    });
    expect(clash.status).toBe(409);
  });

  it('publishes a landing page and completes an e-sign envelope', async () => {
    const page = await h.as(h.admin).post(crm('/landing-pages'), {
      name: 'Launch',
      slug: `launch-${Date.now() % 1e5}`,
      headline: 'Ship faster',
      body: 'Holqen brings sales, delivery, and finance onto one desk.',
      ctaLabel: 'Talk to us',
      ctaHref: '/capture',
      published: true,
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const pub = await h.anon.get(`/api/v1/public/growth/pages/${h.workspaceId}/${page.body.slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.headline).toBe('Ship faster');

    const envelope = await h.as(h.admin).post(crm('/envelopes'), {
      title: 'Mutual NDA',
      documentBody: 'The parties agree to keep shared information confidential.',
      recipients: [{ name: 'Priya Shah', email: 'priya@example.com' }],
    });
    expect(envelope.status, JSON.stringify(envelope.body)).toBe(201);
    const sent = await h.as(h.admin).post(crm(`/envelopes/${envelope.body.id}/send`));
    expect(sent.status).toBe(200);
    const tokenPath = sent.body.recipients[0].publicPath as string;
    const token = tokenPath.split('/').pop();
    const signed = await h.anon.post(`/api/v1/public/growth/sign/${token}`, { signedName: 'Priya Shah' });
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect(signed.body.envelopeStatus).toBe('completed');
  });

  it('stores custom lead form fields and writes answers onto the lead', async () => {
    const slug = `form-${Date.now() % 1e5}`;
    const created = await h.as(h.admin).post(crm('/lead-forms'), {
      name: 'Demo request',
      slug,
      defaultSource: 'Website',
      fields: [{ key: 'budget', label: 'Budget', type: 'text', required: true }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const form = (created.body.items as Array<{ slug: string; publicToken: string; fields: unknown[] }>).find((row) => row.slug === slug);
    expect(form?.fields.length).toBe(1);
    const missing = await h.anon.post(crm('/lead-capture'), {
      firstName: 'Kiran',
      lastName: 'Rao',
      email: 'kiran@example.com',
    }, { 'x-lead-form-token': form!.publicToken });
    expect(missing.status).toBe(422);
    const captured = await h.anon.post(crm('/lead-capture'), {
      firstName: 'Kiran',
      lastName: 'Rao',
      email: 'kiran@example.com',
      extras: { budget: '5 lakh' },
    }, { 'x-lead-form-token': form!.publicToken });
    expect(captured.status, JSON.stringify(captured.body)).toBe(201);
  });
});
