import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_ROLE_SLUG_PREFIX } from './cleanup.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let navIds: Record<string, string>;
let systemRoleIds: Record<string, string>;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';
const slug = (label: string) => `${TEST_ROLE_SLUG_PREFIX}${label}-${Date.now().toString(36)}-${++counter}`;

beforeAll(async () => {
  h = await createHarness();
  const nav = await h.db.query<{ id: string; slug: string }>(`SELECT id, slug FROM core_nav_nodes WHERE deleted_at IS NULL`);
  navIds = Object.fromEntries(nav.rows.map((r) => [r.slug, r.id]));
  const roles = await h.db.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM core_roles WHERE organization_id IS NULL AND deleted_at IS NULL`,
  );
  systemRoleIds = Object.fromEntries(roles.rows.map((r) => [r.slug, r.id]));
});

afterAll(async () => {
  await h?.close();
});

async function createRole(label: string) {
  const res = await h.as(h.admin).post('/api/v1/rbac/roles', { slug: slug(label), name: `E2E ${label}` });
  expect(res.status).toBe(201);
  return res.body as { id: string; slug: string; version: number };
}

const canListWorkspaces = async (user: TestUser) => (await h.as(user).get('/api/v1/workspaces')).status;

describe('roles', () => {
  it('lists system and organization roles for an admin', async () => {
    const res = await h.as(h.admin).get('/api/v1/rbac/roles?pageSize=100');
    expect(res.status).toBe(200);
    const slugs = res.body.items.map((r: { slug: string }) => r.slug);
    expect(slugs).toEqual(expect.arrayContaining(['admin', 'member', 'owner']));
  });

  it('is forbidden for a plain employee', async () => {
    expect((await h.as(h.member).get('/api/v1/rbac/roles')).status).toBe(403);
    expect((await h.as(h.member).post('/api/v1/rbac/roles', { slug: slug('x'), name: 'E2E x' })).status).toBe(403);
  });

  it('creates an organization-scoped custom role', async () => {
    const role = await createRole('custom');
    expect(role).toMatchObject({ organizationId: h.organizationId, isSystem: false, isPlatform: false, version: 1 });
    const read = await h.as(h.admin).get(`/api/v1/rbac/roles/${role.id}`);
    expect(read.status).toBe(200);
    expect(read.headers.get('etag')).toBe('"1"');
  });

  it('refuses reserved, invalid and duplicate slugs', async () => {
    const reserved = await h.as(h.admin).post('/api/v1/rbac/roles', { slug: 'admin', name: 'Fake admin' });
    expect(reserved.status).toBe(409);
    expect(reserved.body.code).toBe('RESERVED_SLUG');

    expect((await h.as(h.admin).post('/api/v1/rbac/roles', { slug: 'Not Valid!', name: 'E2E bad' })).status).toBe(422);

    const role = await createRole('dupe');
    const dupe = await h.as(h.admin).post('/api/v1/rbac/roles', { slug: role.slug, name: 'E2E dupe again' });
    expect(dupe.status).toBe(409);
  });

  it('updates with optimistic concurrency', async () => {
    const role = await createRole('update');
    const res = await h.as(h.admin).patch(`/api/v1/rbac/roles/${role.id}`, { name: 'E2E renamed', description: 'Updated' }, { 'if-match': '"1"' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'E2E renamed', description: 'Updated', version: 2 });

    const stale = await h.as(h.admin).patch(`/api/v1/rbac/roles/${role.id}`, { name: 'E2E stale' }, { 'if-match': '"1"' });
    expect(stale.status).toBe(409);
    expect((await h.as(h.admin).patch(`/api/v1/rbac/roles/${role.id}`, {})).status).toBe(422);
  });

  it('archives and restores a role', async () => {
    const role = await createRole('archive');
    const archived = await h.as(h.admin).delete(`/api/v1/rbac/roles/${role.id}`);
    expect(archived.status).toBe(200);
    expect(archived.body.deletedAt).not.toBeNull();
    expect((await h.as(h.admin).get(`/api/v1/rbac/roles/${role.id}`)).status).toBe(404);

    const withDeleted = await h.as(h.admin).get('/api/v1/rbac/roles?includeDeleted=true&pageSize=100');
    expect(withDeleted.body.items.map((r: { id: string }) => r.id)).toContain(role.id);

    const restored = await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/actions/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.deletedAt).toBeNull();
  });

  it('validates ids and 404s unknown roles', async () => {
    expect((await h.as(h.admin).get('/api/v1/rbac/roles/not-a-uuid')).status).toBe(422);
    expect((await h.as(h.admin).get(`/api/v1/rbac/roles/${MISSING}`)).status).toBe(404);
  });
});

describe('role grants', () => {
  it('sets, lists and removes a nav grant on a custom role', async () => {
    const role = await createRole('grants');
    const set = await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: navIds['work.projects'], level: 500 });
    expect(set.status).toBe(201);
    expect(set.body).toMatchObject({ roleId: role.id, navNodeId: navIds['work.projects'], level: 500 });

    const upgraded = await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: navIds['work.projects'], level: 800 });
    expect(upgraded.status).toBe(201);

    const list = await h.as(h.admin).get(`/api/v1/rbac/roles/${role.id}/grants`);
    expect(list.status).toBe(200);
    expect(list.body).toEqual([expect.objectContaining({ navNodeId: navIds['work.projects'], level: 800 })]);

    expect((await h.as(h.admin).delete(`/api/v1/rbac/roles/${role.id}/grants/${navIds['work.projects']}`)).status).toBe(204);
    expect((await h.as(h.admin).get(`/api/v1/rbac/roles/${role.id}/grants`)).body).toEqual([]);
  });

  it('only accepts the defined access levels', async () => {
    const role = await createRole('levels');
    const res = await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: navIds['work.projects'], level: 999 });
    expect(res.status).toBe(422);
  });

  it('404s an unknown nav node', async () => {
    const role = await createRole('badnode');
    const res = await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: MISSING, level: 100 });
    expect(res.status).toBe(404);
  });

  it('refuses grants on owner/admin roles', async () => {
    const res = await h.as(h.admin).post(`/api/v1/rbac/roles/${systemRoleIds.admin}/grants`, { navNodeId: navIds['work.projects'], level: 100 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('SYSTEM_ROLE');
  });

  it('stops an org admin from changing a shared system role', async () => {
    const res = await h.as(h.admin).post(`/api/v1/rbac/roles/${systemRoleIds.member}/grants`, { navNodeId: navIds.workspaces, level: 100 });
    expect(res.status).toBe(403);
    expect((await h.as(h.admin).delete(`/api/v1/rbac/roles/${systemRoleIds.member}/grants/${navIds['work.projects']}`)).status).toBe(403);
  });
});

describe('role assignment drives effective permissions', () => {
  it('grants access when a role is assigned and removes it when unassigned', async () => {
    const user = await h.seedUser({ label: 'assignee', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const role = await createRole('viewer');
    await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: navIds.workspaces, level: 100 });
    expect(await canListWorkspaces(user)).toBe(403);

    expect((await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/users/${user.id}`)).status).toBe(204);
    expect(await canListWorkspaces(user)).toBe(200);
    expect((await h.as(user).post('/api/v1/workspaces', { name: 'E2E x', slug: h.uniqueSlug('x'), products: ['wrk'] })).status).toBe(403);

    const roles = await h.as(h.admin).get(`/api/v1/rbac/users/${user.id}/roles`);
    expect(roles.status).toBe(200);
    expect(roles.body.map((r: { id: string }) => r.id)).toContain(role.id);

    expect((await h.as(h.admin).delete(`/api/v1/rbac/roles/${role.id}/users/${user.id}`)).status).toBe(204);
    expect(await canListWorkspaces(user)).toBe(403);
  });

  it('revokes access when the granted role is archived', async () => {
    const user = await h.seedUser({ label: 'archived-role', roles: ['member'] });
    const role = await createRole('temp');
    await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/grants`, { navNodeId: navIds.workspaces, level: 100 });
    await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/users/${user.id}`);
    expect(await canListWorkspaces(user)).toBe(200);

    await h.as(h.admin).delete(`/api/v1/rbac/roles/${role.id}`);
    expect(await canListWorkspaces(user)).toBe(403);
  });

  it('refuses to assign roles to users outside the organization', async () => {
    const role = await createRole('outside');
    const loner = await h.seedUser({ label: 'loner', inOrganization: false, login: false });
    expect((await h.as(h.admin).post(`/api/v1/rbac/roles/${role.id}/users/${loner.id}`)).status).toBe(404);
    expect((await h.as(h.admin).get(`/api/v1/rbac/users/${loner.id}/roles`)).status).toBe(404);
  });

  it('is forbidden for a plain employee', async () => {
    const role = await createRole('selfassign');
    expect((await h.as(h.member).post(`/api/v1/rbac/roles/${role.id}/users/${h.member.id}`)).status).toBe(403);
  });
});

describe('direct user grants', () => {
  it('sets, lists and removes a direct grant that changes access', async () => {
    const user = await h.seedUser({ label: 'direct', roles: ['member'] });
    expect(await canListWorkspaces(user)).toBe(403);

    const set = await h.as(h.admin).post(`/api/v1/rbac/users/${user.id}/grants`, { navNodeId: navIds.workspaces, level: 100 });
    expect(set.status).toBe(201);
    expect(set.body).toMatchObject({ userId: user.id, navNodeId: navIds.workspaces, level: 100, grantedBy: h.admin.id });
    expect(await canListWorkspaces(user)).toBe(200);

    const list = await h.as(h.admin).get(`/api/v1/rbac/users/${user.id}/grants`);
    expect(list.body).toEqual([expect.objectContaining({ navNodeId: navIds.workspaces, level: 100 })]);

    expect((await h.as(h.admin).delete(`/api/v1/rbac/users/${user.id}/grants/${navIds.workspaces}`)).status).toBe(204);
    expect(await canListWorkspaces(user)).toBe(403);
  });

  it('404s users outside the organization', async () => {
    const loner = await h.seedUser({ label: 'grant-loner', inOrganization: false, login: false });
    expect((await h.as(h.admin).get(`/api/v1/rbac/users/${loner.id}/grants`)).status).toBe(404);
    expect((await h.as(h.admin).post(`/api/v1/rbac/users/${loner.id}/grants`, { navNodeId: navIds.workspaces, level: 100 })).status).toBe(404);
  });

  it('stops an employee from granting themselves access', async () => {
    const res = await h.as(h.member).post(`/api/v1/rbac/users/${h.member.id}/grants`, { navNodeId: navIds.workspaces, level: 1000 });
    expect(res.status).toBe(403);
  });
});

describe('nav tree', () => {
  let owner: TestUser;

  beforeAll(async () => {
    owner = await h.seedUser({ label: 'platform-owner', platformOwner: true });
  });

  it('lists the full tree for an admin and hides it from employees', async () => {
    const res = await h.as(h.admin).get('/api/v1/rbac/nav-nodes');
    expect(res.status).toBe(200);
    const roots = res.body.map((item: { node: { slug: string } }) => item.node.slug);
    expect(roots).toEqual(expect.arrayContaining(['work', 'settings']));
    expect((await h.as(h.member).get('/api/v1/rbac/nav-nodes')).status).toBe(403);
  });

  it('only lets the platform owner change the tree', async () => {
    const body = { type: 'sidebar', slug: slug('nav-denied'), name: 'E2E denied' };
    expect((await h.as(h.admin).post('/api/v1/rbac/nav-nodes', body)).status).toBe(403);
    expect((await h.as(h.member).post('/api/v1/rbac/nav-nodes', body)).status).toBe(403);
    expect((await h.as(h.admin).patch(`/api/v1/rbac/nav-nodes/${navIds.work}`, { name: 'Hijacked' })).status).toBe(403);
  });

  it('creates, updates, reorders, archives and restores nav nodes as the platform owner', async () => {
    const parent = await h.as(owner).post('/api/v1/rbac/nav-nodes', { type: 'sidebar', slug: slug('nav-root'), name: 'E2E root', position: 9000 });
    expect(parent.status).toBe(201);
    const child = await h.as(owner).post('/api/v1/rbac/nav-nodes', {
      type: 'subsidebar',
      parentId: parent.body.id,
      slug: slug('nav-child'),
      name: 'E2E child',
    });
    expect(child.status).toBe(201);
    expect(child.body.parentId).toBe(parent.body.id);

    const read = await h.as(h.admin).get(`/api/v1/rbac/nav-nodes/${child.body.id}`);
    expect(read.status).toBe(200);

    const updated = await h.as(owner).patch(`/api/v1/rbac/nav-nodes/${child.body.id}`, { name: 'E2E child renamed', isActive: false });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: 'E2E child renamed', isActive: false });

    const reordered = await h.as(owner).post('/api/v1/rbac/nav-nodes/reorder', { items: [{ id: parent.body.id, position: 9001 }] });
    expect(reordered.status).toBe(200);
    expect(reordered.body[0].position).toBe(9001);

    const blocked = await h.as(owner).delete(`/api/v1/rbac/nav-nodes/${parent.body.id}`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('HAS_CHILDREN');

    expect((await h.as(owner).delete(`/api/v1/rbac/nav-nodes/${child.body.id}`)).status).toBe(200);
    expect((await h.as(owner).delete(`/api/v1/rbac/nav-nodes/${parent.body.id}`)).status).toBe(200);
    const restored = await h.as(owner).post(`/api/v1/rbac/nav-nodes/${parent.body.id}/actions/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.deletedAt).toBeNull();
  });

  it('validates nav node input', async () => {
    expect((await h.as(owner).post('/api/v1/rbac/nav-nodes', { type: 'tab', slug: slug('bad'), name: 'E2E' })).status).toBe(422);
    expect((await h.as(owner).post('/api/v1/rbac/nav-nodes/reorder', { items: [] })).status).toBe(422);
    expect((await h.as(owner).patch(`/api/v1/rbac/nav-nodes/${MISSING}`, { name: 'x' })).status).toBe(404);
  });
});

describe('GET /api/v1/me/nav', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get('/api/v1/me/nav')).status).toBe(401);
  });

  it('shows an employee only the rooms their roles grant', async () => {
    const res = await h.as(h.member).get('/api/v1/me/nav');
    expect(res.status).toBe(200);
    const slugs = res.body.map((n: { slug: string }) => n.slug);
    expect(slugs).toContain('work');
    expect(slugs).not.toContain('settings');
    const work = res.body.find((n: { slug: string }) => n.slug === 'work');
    expect(work.effectiveLevel).toBe(300);
  });

  it('shows an org admin every room at full level', async () => {
    const res = await h.as(h.admin).get('/api/v1/me/nav');
    expect(res.status).toBe(200);
    const slugs = res.body.map((n: { slug: string }) => n.slug);
    expect(slugs).toEqual(expect.arrayContaining(['work', 'settings']));
  });
});
