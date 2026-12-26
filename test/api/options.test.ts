import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_OPTION_NAME_PREFIX } from './cleanup.js';
import { createHarness, type Harness } from './harness.js';

let h: Harness;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';
const name = (label: string) => `${TEST_OPTION_NAME_PREFIX}${label} ${Date.now().toString(36)}${++counter}`;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

async function seedOption(kind: string, label: string) {
  const id = randomUUID();
  const optionName = name(label);
  const code = optionName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  await h.db.query(
    `INSERT INTO cfg_options (id, organization_id, kind, name, code, position, is_locked)
     VALUES ($1, $2, $3, $4, $5, 1000, false)`,
    [id, h.organizationId, kind, optionName, code],
  );
  return { id, name: optionName, code };
}

const listIds = async (kind: string) =>
  (await h.as(h.admin).get(`/api/v1/options?kind=${kind}&pageSize=100`)).body.items.map((o: { id: string }) => o.id);

describe('GET /api/v1/options', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get('/api/v1/options?kind=status')).status).toBe(401);
  });

  it('lists the built-in values for a catalog', async () => {
    const res = await h.as(h.member).get('/api/v1/options?kind=status&pageSize=100');
    expect(res.status).toBe(200);
    const codes = res.body.items.map((o: { code: string }) => o.code);
    expect(codes).toEqual(expect.arrayContaining(['planned', 'active', 'completed']));
  });

  it('rejects an unknown or missing catalog', async () => {
    expect((await h.as(h.member).get('/api/v1/options?kind=flavours')).status).toBe(422);
    expect((await h.as(h.member).get('/api/v1/options')).status).toBe(422);
  });

  it('includes organization values next to built-ins', async () => {
    const seeded = await seedOption('department', 'Listed');
    expect(await listIds('department')).toContain(seeded.id);
  });
});

describe('POST /api/v1/options', () => {
  it('creates an organization-scoped value', async () => {
    const res = await h.as(h.admin).post('/api/v1/options', { kind: 'department', name: name('Research'), color: '#123abc' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ organizationId: h.organizationId, kind: 'department', color: '#123abc' });
  });

  it('refuses a duplicate name in the same catalog', async () => {
    const seeded = await seedOption('designation', 'Unique');
    const res = await h.as(h.admin).post('/api/v1/options', { kind: 'designation', name: seeded.name });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OPTION_EXISTS');
  });

  it('validates the body', async () => {
    expect((await h.as(h.admin).post('/api/v1/options', { kind: 'department', name: '' })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/options', { kind: 'department', name: name('c'), color: 'blue' })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/options', { kind: 'flavour', name: name('c') })).status).toBe(422);
  });

  it('is forbidden without the catalog’s settings permission', async () => {
    const res = await h.as(h.member).post('/api/v1/options', { kind: 'department', name: name('Denied') });
    expect(res.status).toBe(403);
  });
});

describe('PATCH /api/v1/options/:id', () => {
  it('persists a rename, recolour and deactivation', async () => {
    const seeded = await seedOption('department', 'Rename');
    const renamed = name('Renamed');
    const res = await h.as(h.admin).patch(`/api/v1/options/${seeded.id}`, { name: renamed, color: '#000000', lifecycleStatus: 'inactive' });
    expect(res.status).toBe(200);
    const stored = await h.db.query(`SELECT name, color, lifecycle_status FROM cfg_options WHERE id = $1`, [seeded.id]);
    expect(stored.rows[0]).toEqual({ name: renamed, color: '#000000', lifecycle_status: 'inactive' });
  });

  it('responds with the renamed value', async () => {
    const seeded = await seedOption('department', 'RenameEcho');
    const renamed = name('Echo');
    const res = await h.as(h.admin).patch(`/api/v1/options/${seeded.id}`, { name: renamed });
    expect(res.body.name).toBe(renamed);
  });

  it('refuses to rename a built-in value', async () => {
    const res = await h.as(h.admin).patch(`/api/v1/options/${await h.option('status', 'active')}`, { name: 'Hijacked' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OPTION_LOCKED');
  });

  it('only allows a lifecycle status on departments and designations', async () => {
    const seeded = await seedOption('currency', 'Coin');
    const res = await h.as(h.admin).patch(`/api/v1/options/${seeded.id}`, { lifecycleStatus: 'inactive' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OPTION_LOCKED');
  });

  it('validates the body and 404s unknown ids', async () => {
    const seeded = await seedOption('department', 'Empty');
    expect((await h.as(h.admin).patch(`/api/v1/options/${seeded.id}`, {})).status).toBe(422);
    expect((await h.as(h.admin).patch(`/api/v1/options/${MISSING}`, { name: 'x' })).status).toBe(404);
    expect((await h.as(h.admin).patch('/api/v1/options/not-a-uuid', { name: 'x' })).status).toBe(422);
  });

  it('is forbidden for a plain employee', async () => {
    const seeded = await seedOption('department', 'MemberEdit');
    expect((await h.as(h.member).patch(`/api/v1/options/${seeded.id}`, { name: name('Nope') })).status).toBe(403);
  });
});

describe('DELETE /api/v1/options/:id', () => {
  it('removes an unused organization value', async () => {
    const seeded = await seedOption('department', 'Delete');
    expect((await h.as(h.admin).delete(`/api/v1/options/${seeded.id}`)).status).toBe(204);
    expect(await listIds('department')).not.toContain(seeded.id);
    expect((await h.as(h.admin).delete(`/api/v1/options/${seeded.id}`)).status).toBe(404);
  });

  it('refuses to delete a built-in value', async () => {
    const res = await h.as(h.admin).delete(`/api/v1/options/${await h.option('priority', 'low')}`);
    expect([404, 409]).toContain(res.status);
    const still = await h.as(h.admin).get('/api/v1/options?kind=priority&pageSize=100');
    expect(still.body.items.map((o: { code: string }) => o.code)).toContain('low');
  });

  it('refuses to delete a value that a project uses', async () => {
    const dept = await seedOption('department', 'InUse');
    const project = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/projects`, {
      name: 'E2E dept project',
      statusId: await h.option('status', 'active'),
      priorityId: await h.option('priority', 'medium'),
      healthId: await h.option('health', 'on_track'),
      currencyId: await h.option('currency', 'USD'),
      departmentId: dept.id,
    });
    expect(project.status).toBe(201);
    const res = await h.as(h.admin).delete(`/api/v1/options/${dept.id}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OPTION_IN_USE');
  });

  it('is forbidden for a plain employee', async () => {
    const seeded = await seedOption('department', 'MemberDelete');
    expect((await h.as(h.member).delete(`/api/v1/options/${seeded.id}`)).status).toBe(403);
  });
});
