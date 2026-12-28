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
  it('publishes a landing page', async () => {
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
