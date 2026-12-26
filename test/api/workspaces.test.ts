import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const MISSING = '00000000-0000-4000-8000-000000000000';
const ws = (id: string, rest = '') => `/api/v1/workspaces/${id}${rest}`;

async function createWorkspace(label: string, products = ['wrk', 'crm']) {
  const slug = h.uniqueSlug(label);
  const res = await h.as(h.admin).post('/api/v1/workspaces', { name: `E2E ${label}`, slug, products });
  expect(res.status).toBe(201);
  return res.body as { id: string; slug: string; version: number };
}

describe('GET /api/v1/workspaces', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get('/api/v1/workspaces')).status).toBe(401);
  });

  it('lists the organization’s workspaces for an admin', async () => {
    const res = await h.as(h.admin).get('/api/v1/workspaces?pageSize=100');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, pageSize: 100 });
    const ids = res.body.items.map((w: { id: string }) => w.id);
    expect(ids).toEqual(expect.arrayContaining([h.workspaceId, h.otherWorkspaceId]));
  });

  it('is forbidden without the workspaces permission', async () => {
    const res = await h.as(h.member).get('/api/v1/workspaces');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN', details: { required: 'workspaces' } });
  });
});

describe('POST /api/v1/workspaces', () => {
  it('creates a workspace, makes the creator an admin and inherits the organization plan', async () => {
    const created = await createWorkspace('create', ['wrk', 'aut']);
    expect(created).toMatchObject({ organizationId: h.organizationId, version: 1, deletedAt: null });

    const members = await h.as(h.admin).get(ws(created.id, '/members'));
    expect(members.status).toBe(200);
    expect(members.body.items).toEqual([expect.objectContaining({ userId: h.admin.id, role: 'admin', email: h.admin.email })]);

    const products = await h.as(h.admin).get(ws(created.id, '/products'));
    expect(products.status).toBe(200);
    expect(products.body.products).toEqual(expect.arrayContaining(['wrk', 'crm', 'fin']));
  });

  it('normalises the slug and rejects invalid ones', async () => {
    expect((await h.as(h.admin).post('/api/v1/workspaces', { name: 'Bad', slug: 'has spaces', products: ['wrk'] })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/workspaces', { name: 'Bad', slug: 'ab', products: ['wrk'] })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/workspaces', { name: 'Bad', slug: h.uniqueSlug('x'), products: ['nope'] })).status).toBe(422);
  });

  it('refuses a duplicate slug', async () => {
    const first = await createWorkspace('dupe');
    const res = await h.as(h.admin).post('/api/v1/workspaces', { name: 'E2E dupe 2', slug: first.slug, products: ['wrk'] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SLUG_TAKEN');
  });

  it('is forbidden for a plain employee', async () => {
    const res = await h.as(h.member).post('/api/v1/workspaces', { name: 'E2E nope', slug: h.uniqueSlug('nope'), products: ['wrk'] });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/v1/workspaces/:id', () => {
  it('returns the workspace with an ETag', async () => {
    const res = await h.as(h.admin).get(ws(h.workspaceId));
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(h.workspaceId);
    expect(res.headers.get('etag')).toBe(`"${res.body.version}"`);
  });

  it('validates the id and 404s unknown workspaces', async () => {
    expect((await h.as(h.admin).get(ws('not-a-uuid'))).status).toBe(422);
    expect((await h.as(h.admin).get(ws(MISSING))).status).toBe(404);
  });
});

describe('PATCH /api/v1/workspaces/:id', () => {
  it('updates details with optimistic concurrency', async () => {
    const created = await createWorkspace('patch');
    const res = await h.as(h.admin).patch(
      ws(created.id),
      { name: 'E2E patched', description: 'Updated by tests', preferences: { guestAccess: true } },
      { 'if-match': `"${created.version}"` },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'E2E patched', description: 'Updated by tests', version: created.version + 1 });
    expect(res.body.preferences.guestAccess).toBe(true);
    expect(res.headers.get('etag')).toBe(`"${created.version + 1}"`);

    const stale = await h.as(h.admin).patch(ws(created.id), { name: 'E2E stale' }, { 'if-match': `"${created.version}"` });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('rejects empty and unknown-field bodies', async () => {
    expect((await h.as(h.admin).patch(ws(h.workspaceId), {})).status).toBe(422);
    expect((await h.as(h.admin).patch(ws(h.workspaceId), { organizationId: MISSING })).status).toBe(422);
  });

  it('is forbidden without settings.general', async () => {
    expect((await h.as(h.member).patch(ws(h.workspaceId), { name: 'E2E hijack' })).status).toBe(403);
  });
});

describe('archive and restore', () => {
  it('archives a workspace, hides it, and restores it', async () => {
    const created = await createWorkspace('archive');
    const archived = await h.as(h.admin).delete(ws(created.id));
    expect(archived.status).toBe(200);
    expect(archived.body.deletedAt).not.toBeNull();

    expect((await h.as(h.admin).get(ws(created.id))).status).toBe(404);
    const withDeleted = await h.as(h.admin).get(ws(created.id, '?includeDeleted=true'));
    expect(withDeleted.status).toBe(200);
    const listed = await h.as(h.admin).get('/api/v1/workspaces?includeDeleted=true&pageSize=100');
    expect(listed.body.items.map((w: { id: string }) => w.id)).toContain(created.id);

    const restored = await h.as(h.admin).post(ws(created.id, '/actions/restore'));
    expect(restored.status).toBe(200);
    expect(restored.body.deletedAt).toBeNull();
    expect((await h.as(h.admin).get(ws(created.id))).status).toBe(200);
  });

  it('is forbidden for a plain employee', async () => {
    expect((await h.as(h.member).delete(ws(h.workspaceId))).status).toBe(403);
    expect((await h.as(h.member).post(ws(h.workspaceId, '/actions/restore'))).status).toBe(403);
  });
});

describe('POST /api/v1/workspaces/:id/actions/activate', () => {
  it('issues a session scoped to the chosen workspace', async () => {
    const res = await h.as(h.admin).post(ws(h.otherWorkspaceId, '/actions/activate'));
    expect(res.status).toBe(200);
    expect(res.body.workspace.id).toBe(h.otherWorkspaceId);
    const me = await h.as(res.body.accessToken).get('/api/v1/auth/me');
    expect(me.body.workspace.id).toBe(h.otherWorkspaceId);
    await h.as(h.admin).post(ws(h.workspaceId, '/actions/activate'));
  });

  it('404s an unknown workspace', async () => {
    expect((await h.as(h.admin).post(ws(MISSING, '/actions/activate'))).status).toBe(404);
  });
});

describe('workspace products', () => {
  it('does not let an org admin replace the product set', async () => {
    const created = await createWorkspace('products', ['wrk']);
    const res = await h.as(h.admin).put(ws(created.id, '/products'), { products: ['crm', 'peo', 'crm'] });
    expect(res.status).toBe(403);
  });

  it('validates the product keys', async () => {
    expect((await h.as(h.admin).put(ws(h.workspaceId, '/products'), { products: [] })).status).toBe(422);
    expect((await h.as(h.admin).put(ws(h.workspaceId, '/products'), { products: ['zzz'] })).status).toBe(422);
  });

  it('is forbidden for a plain employee', async () => {
    expect((await h.as(h.member).get(ws(h.workspaceId, '/products'))).status).toBe(403);
    expect((await h.as(h.member).put(ws(h.workspaceId, '/products'), { products: ['wrk'] })).status).toBe(403);
  });
});

describe('GET /api/v1/workspaces/:id/members', () => {
  it('lists seats with user names', async () => {
    const res = await h.as(h.admin).get(ws(h.workspaceId, '/members'));
    expect(res.status).toBe(200);
    const seats = res.body.items as { userId: string; role: string; email: string }[];
    expect(seats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: h.admin.id, role: 'admin', email: h.admin.email }),
        expect.objectContaining({ userId: h.member.id, role: 'member', email: h.member.email }),
      ]),
    );
    expect(seats.map((s) => s.userId)).not.toContain(h.outsider.id);
  });

  it('is forbidden without settings.members', async () => {
    expect((await h.as(h.member).get(ws(h.workspaceId, '/members'))).status).toBe(403);
  });
});

describe('workspace settings', () => {
  it('reads the merged settings profile', async () => {
    const res = await h.as(h.admin).get(ws(h.workspaceId, '/settings/profile'));
    expect(res.status).toBe(200);
    for (const section of ['branding', 'communication', 'security', 'billing', 'data', 'customization']) {
      expect(res.body).toHaveProperty(section);
    }
  });

  it('patches a section and keeps sibling values', async () => {
    const res = await h.as(h.admin).patch(ws(h.workspaceId, '/settings/branding'), { accentColor: '#112233', displayName: 'E2E Brand' });
    expect(res.status).toBe(200);
    expect(res.body.branding).toMatchObject({ accentColor: '#112233', displayName: 'E2E Brand' });

    const again = await h.as(h.admin).patch(ws(h.workspaceId, '/settings/branding'), { displayName: 'E2E Brand 2' });
    expect(again.body.branding).toMatchObject({ accentColor: '#112233', displayName: 'E2E Brand 2' });

    const read = await h.as(h.admin).get(ws(h.workspaceId, '/settings/profile'));
    expect(read.body.branding.displayName).toBe('E2E Brand 2');
  });

  it('validates the section and body', async () => {
    expect((await h.as(h.admin).patch(ws(h.workspaceId, '/settings/nonsense'), {})).status).toBe(422);
    expect((await h.as(h.admin).patch(ws(h.workspaceId, '/settings/branding'), { accentColor: 'red' })).status).toBe(422);
    expect((await h.as(h.admin).patch(ws(h.workspaceId, '/settings/branding'), { unknownKey: 1 })).status).toBe(422);
  });

  it('reports usage counts', async () => {
    const res = await h.as(h.admin).get(ws(h.workspaceId, '/settings/usage'));
    expect(res.status).toBe(200);
    expect(typeof res.body).toBe('object');
  });

  it('lists the activity log including settings changes', async () => {
    await h.as(h.admin).patch(ws(h.workspaceId, '/settings/data'), { analyticsEnabled: false });
    const res = await h.as(h.admin).get(ws(h.workspaceId, '/settings/activity'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items.length).toBeGreaterThan(0);
  });

  it('refuses a Slack test without a configured webhook', async () => {
    const res = await h.as(h.admin).post(ws(h.workspaceId, '/settings/actions/test-slack'), {});
    expect(res.status).toBe(422);
  });

  it('creates, lists and revokes API keys without exposing the secret again', async () => {
    const created = await h.as(h.admin).post(ws(h.workspaceId, '/settings/api-keys'), { name: 'E2E key', scopes: ['read'], expiresInDays: 30 });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^znx_/);
    const keyId = created.body.key.id;

    const list = await h.as(h.admin).get(ws(h.workspaceId, '/settings/api-keys'));
    expect(list.status).toBe(200);
    const listed = list.body.find((k: { id: string }) => k.id === keyId);
    expect(listed).toBeDefined();
    expect(JSON.stringify(list.body)).not.toContain(created.body.secret);

    expect((await h.as(h.admin).delete(ws(h.workspaceId, `/settings/api-keys/${keyId}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(ws(h.workspaceId, `/settings/api-keys/${keyId}`))).status).toBe(404);
    const after = await h.as(h.admin).get(ws(h.workspaceId, '/settings/api-keys'));
    expect(after.body.find((k: { id: string }) => k.id === keyId)).toBeUndefined();
  });

  it('validates API key input', async () => {
    expect((await h.as(h.admin).post(ws(h.workspaceId, '/settings/api-keys'), { name: 'E2E', scopes: [] })).status).toBe(422);
  });

  it('creates, lists and deletes custom fields', async () => {
    const created = await h.as(h.admin).post(ws(h.workspaceId, '/settings/custom-fields'), {
      entity: 'task',
      key: 'e2e_story_points',
      label: 'Story points',
      fieldType: 'number',
    });
    expect(created.status).toBe(201);
    const fieldId = created.body.id;

    const list = await h.as(h.admin).get(ws(h.workspaceId, '/settings/custom-fields'));
    expect(list.body.map((f: { id: string }) => f.id)).toContain(fieldId);

    expect((await h.as(h.admin).delete(ws(h.workspaceId, `/settings/custom-fields/${fieldId}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(ws(h.workspaceId, `/settings/custom-fields/${fieldId}`))).status).toBe(404);
  });

  it('validates custom field keys', async () => {
    const res = await h.as(h.admin).post(ws(h.workspaceId, '/settings/custom-fields'), {
      entity: 'task',
      key: 'Bad Key',
      label: 'Bad',
      fieldType: 'text',
    });
    expect(res.status).toBe(422);
  });

  it('runs a settings export and serves it as a download', async () => {
    const created = await h.as(h.admin).post(ws(h.workspaceId, '/settings/exports'), { scope: 'settings' });
    expect(created.status).toBe(201);
    const jobId = created.body.id;

    const list = await h.as(h.admin).get(ws(h.workspaceId, '/settings/exports'));
    expect(list.status).toBe(200);
    expect(list.body.items.map((j: { id: string }) => j.id)).toContain(jobId);

    const download = await h.as(h.admin).get(ws(h.workspaceId, `/settings/exports/${jobId}/download`));
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain(`workspace-export-${jobId}.json`);
    expect(() => JSON.parse(download.text)).not.toThrow();

    expect((await h.as(h.admin).get(ws(h.workspaceId, `/settings/exports/${MISSING}/download`))).status).toBe(404);
  });

  it('is forbidden for a plain employee on every settings route', async () => {
    const m = h.as(h.member);
    const statuses = await Promise.all([
      m.get(ws(h.workspaceId, '/settings/profile')),
      m.patch(ws(h.workspaceId, '/settings/branding'), { accentColor: '#000000' }),
      m.get(ws(h.workspaceId, '/settings/usage')),
      m.get(ws(h.workspaceId, '/settings/activity')),
      m.get(ws(h.workspaceId, '/settings/api-keys')),
      m.post(ws(h.workspaceId, '/settings/api-keys'), { name: 'x', scopes: ['read'] }),
      m.get(ws(h.workspaceId, '/settings/custom-fields')),
      m.get(ws(h.workspaceId, '/settings/exports')),
    ]);
    expect(statuses.map((r) => r.status)).toEqual(statuses.map(() => 403));
  });
});
