import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

describe('GET /api/v1/organizations/me', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get('/api/v1/organizations/me')).status).toBe(401);
  });

  it('returns the caller’s organization with an ETag', async () => {
    const res = await h.as(h.admin).get('/api/v1/organizations/me');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: h.organizationId });
    expect(res.headers.get('etag')).toBe(`"${res.body.version}"`);
  });

  it('is readable by every organization member', async () => {
    const res = await h.as(h.member).get('/api/v1/organizations/me');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(h.organizationId);
  });

  it('is 404 for a user without an organization', async () => {
    const loner = await h.seedUser({ label: 'loner', inOrganization: false });
    const res = await h.as(loner).get('/api/v1/organizations/me');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/organizations/me/people', () => {
  it('pages through the organization’s users', async () => {
    const res = await h.as(h.admin).get('/api/v1/organizations/me/people?pageSize=100');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, pageSize: 100 });
    const ids = res.body.items.map((u: { id: string }) => u.id);
    expect(ids).toEqual(expect.arrayContaining([h.admin.id, h.member.id, h.outsider.id]));
    expect(res.body.items[0]).not.toHaveProperty('passwordHash');
  });

  it('falls back to the default page size for unsupported values', async () => {
    const res = await h.as(h.admin).get('/api/v1/organizations/me/people?pageSize=7&page=-3');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, pageSize: 25 });
  });
});

describe('POST /api/v1/organizations', () => {
  it('validates the body', async () => {
    const res = await h.as(h.admin).post('/api/v1/organizations', { name: 'X', type: 'spaceship', memberCount: 0 });
    expect(res.status).toBe(422);
  });

  it('refuses a second organization for a user who already has one', async () => {
    const res = await h.as(h.admin).post('/api/v1/organizations', { name: 'Second Org', type: 'company', memberCount: 5 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORGANIZATION_EXISTS');
  });

  it('refuses a new organization once the deployment has one', async () => {
    const loner = await h.seedUser({ label: 'founder', inOrganization: false });
    const res = await h.as(loner).post('/api/v1/organizations', { name: 'Rogue Org', type: 'company', memberCount: 5 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORGANIZATION_EXISTS');
  });
});

describe('PATCH /api/v1/organizations/me', () => {
  it('validates the body', async () => {
    expect((await h.as(h.admin).patch('/api/v1/organizations/me', {})).status).toBe(422);
    expect((await h.as(h.admin).patch('/api/v1/organizations/me', { memberCount: 0 })).status).toBe(422);
    expect((await h.as(h.admin).patch('/api/v1/organizations/me', { ownerUserId: h.member.id })).status).toBe(422);
  });

  it('rejects a stale If-Match version without changing anything', async () => {
    const current = await h.as(h.admin).get('/api/v1/organizations/me');
    const res = await h.as(h.admin).patch(
      '/api/v1/organizations/me',
      { name: 'Should not apply' },
      { 'if-match': `"${current.body.version + 100}"` },
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('VERSION_CONFLICT');
    const after = await h.as(h.admin).get('/api/v1/organizations/me');
    expect(after.body.name).toBe(current.body.name);
  });

  it('rejects a malformed If-Match header', async () => {
    const res = await h.as(h.admin).patch('/api/v1/organizations/me', { name: 'Whatever' }, { 'if-match': '"abc"' });
    expect(res.status).toBe(422);
  });

  it('accepts an unchanged value from an admin without bumping the version', async () => {
    const current = await h.as(h.admin).get('/api/v1/organizations/me');
    const res = await h.as(h.admin).patch('/api/v1/organizations/me', { name: current.body.name });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(current.body.version);
  });

  it('forbids a plain employee from editing the organization', async () => {
    const current = await h.as(h.admin).get('/api/v1/organizations/me');
    const res = await h.as(h.member).patch('/api/v1/organizations/me', { name: current.body.name });
    expect(res.status).toBe(403);
  });
});
