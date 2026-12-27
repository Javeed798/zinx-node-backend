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

describe('suite platform', () => {
  it('publishes a site, short link, vault secret, notebook, sheet, and intranet post', async () => {
    const site = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/sites`, {
      name: 'Launch site',
      slug: 'launch-site',
      published: true,
    });
    expect(site.status, JSON.stringify(site.body)).toBe(201);
    const page = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/sites/${site.body.id}/pages`, {
      title: 'About',
      path: 'about',
      body: 'Holqen builds the operating system.',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const pub = await h.as(h.admin).get(`/api/v1/public/suite/sites/${h.workspaceId}/launch-site?page=about`);
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.page.title).toBe('About');

    const link = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/links`, {
      label: 'Launch',
      targetUrl: 'https://holqen.example/launch',
      code: 'launch1',
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const resolved = await h.as(h.admin).get('/api/v1/public/suite/links/launch1');
    expect(resolved.status).toBe(200);
    expect(resolved.body.targetUrl).toBe('https://holqen.example/launch');

    const vault = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/vault`, {
      name: 'Billing portal',
      username: 'ops',
      secret: 'not-a-real-secret',
    });
    expect(vault.status, JSON.stringify(vault.body)).toBe(201);
    expect(vault.body.secret).toBeUndefined();
    const revealed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/vault/${vault.body.id}/reveal`, {});
    expect(revealed.status, JSON.stringify(revealed.body)).toBe(200);
    expect(revealed.body.secret).toBe('not-a-real-secret');

    const book = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/notebooks`, { name: 'Launch notes' });
    expect(book.status, JSON.stringify(book.body)).toBe(201);
    const note = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/notebooks/${book.body.id}/notes`, {
      title: 'Kickoff',
      body: 'Ship the site.',
    });
    expect(note.status, JSON.stringify(note.body)).toBe(201);

    const sheet = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/sheets`, { name: 'Budget' });
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(201);
    const cell = await h.as(h.admin).put(`/api/v1/workspaces/${h.workspaceId}/work/sheets/${sheet.body.id}/cells`, {
      rowIndex: 0,
      colIndex: 0,
      value: 'Revenue',
    });
    expect(cell.status, JSON.stringify(cell.body)).toBe(200);

    const post = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/intranet`, {
      title: 'All hands',
      body: 'Welcome to launch week.',
    });
    expect(post.status, JSON.stringify(post.body)).toBe(201);
  });

  it('records heatmap clicks, assigns an A/B variant, and stores voice settings', async () => {
    const landing = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/landing-pages`, {
      name: 'Launch page',
      slug: 'launch-page',
      headline: 'Original',
      body: 'Original body',
      published: true,
    });
    expect(landing.status, JSON.stringify(landing.body)).toBe(201);

    const heat = await h.as(h.admin).post(`/api/v1/public/suite/pages/${h.workspaceId}/launch-page/heat`, {
      x: 40,
      y: 80,
      viewportW: 1280,
      viewportH: 800,
    });
    expect(heat.status, JSON.stringify(heat.body)).toBe(201);

    const test = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/ab-tests`, {
      name: 'Headline test',
      landingSlug: 'launch-page',
      variantAHeadline: 'A headline',
      variantABody: 'A body',
      variantBHeadline: 'B headline',
      variantBBody: 'B body',
    });
    expect(test.status, JSON.stringify(test.body)).toBe(201);
    const live = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/ab-tests/${test.body.id}/live`);
    expect(live.status).toBe(200);
    const variant = await h.as(h.admin).post(`/api/v1/public/suite/pages/${h.workspaceId}/launch-page/variant`, {
      visitorKey: 'visitor-1',
    });
    expect(variant.status, JSON.stringify(variant.body)).toBe(200);
    expect(['a', 'b']).toContain(variant.body.variant);

    const voice = await h.as(h.admin).put(`/api/v1/workspaces/${h.workspaceId}/service/voice-settings`, {
      callerId: '+910000000000',
      sipUri: 'sip:desk@holqen.local',
      clickToCall: true,
    });
    expect(voice.status, JSON.stringify(voice.body)).toBe(200);
  });
});
