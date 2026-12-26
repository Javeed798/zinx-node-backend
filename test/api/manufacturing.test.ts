import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let planner: TestUser;
let uomId: string;

const mfg = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/manufacturing${rest}`;
const scm = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;

let skuCounter = 0;
async function item(name: string) {
  const res = await h.as(h.admin).post(scm('/items'), {
    sku: `E2E-MFG-${Date.now() % 1_000_000}-${++skuCounter}`,
    name: `E2E ${name}`,
    stockUomId: uomId,
    standardCost: 1,
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function bom(itemId: string, componentIds: string[]) {
  return h.as(planner).post(mfg('/boms'), { itemId, components: componentIds.map((id) => ({ itemId: id, quantity: 2 })) });
}

beforeAll(async () => {
  h = await createHarness();
  for (const ws of [h.workspaceId, h.otherWorkspaceId]) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'mfg') ON CONFLICT DO NOTHING`, [ws]);
  }
  planner = await h.seedUser({ label: 'mfg-planner', roles: ['production-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const uom = await h.as(h.admin).post(scm('/uoms'), { code: 'E2EMF', name: 'E2E unit' });
  expect(uom.status).toBe(201);
  uomId = uom.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('access', () => {
  it('keeps engineering changes away from employees and operators', async () => {
    expect((await h.anon.get(mfg('/boms'))).status).toBe(401);
    expect((await h.as(h.member).get(mfg('/boms'))).status).toBe(403);
    const operator = await h.seedUser({ label: 'mfg-operator', roles: ['production-operator'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    expect((await h.as(operator).get(mfg('/boms'))).status).toBe(200);
    expect((await h.as(operator).post(mfg('/boms'), {})).status).toBe(403);
    expect((await h.as(operator).post(mfg('/work-centers'), { code: 'E2E', name: 'E2E' })).status).toBe(403);
  });

  it('serves every read view', async () => {
    for (const path of ['/dashboard', '/work-centers', '/boms', '/orders', '/planning', '/shop-floor', '/downtime', '/schedule', '/capacity', '/quality-checks', '/ncrs']) {
      expect((await h.as(planner).get(mfg(path))).status, path).toBe(200);
    }
  });
});

describe('work centers', () => {
  it('creates and updates a work center', async () => {
    const created = await h.as(planner).post(mfg('/work-centers'), { code: 'E2E-WC1', name: 'E2E Lathe', costPerHour: 40 });
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    expect((await h.as(planner).patch(mfg(`/work-centers/${id}`), { hoursPerDay: 16 })).status).toBe(200);
    expect((await h.as(planner).post(mfg('/work-centers'), { code: 'E2E-WC2', name: 'E2E bad', hoursPerDay: 30 })).status).toBe(422);
  });
});

describe('bills of materials', () => {
  it('builds, activates and explodes a multi-level BOM', async () => {
    const [bike, wheel, spoke] = [await item('bike'), await item('wheel'), await item('spoke')];
    const wheelBom = await bom(wheel, [spoke]);
    expect(wheelBom.status).toBe(201);
    expect((await h.as(planner).post(mfg(`/boms/${wheelBom.body.id}/activate`), {})).status).toBe(200);

    const bikeBom = await bom(bike, [wheel]);
    expect(bikeBom.status).toBe(201);
    expect((await h.as(planner).post(mfg(`/boms/${bikeBom.body.id}/activate`), {})).status).toBe(200);

    const exploded = await h.as(planner).get(mfg(`/boms/${bikeBom.body.id}/explode?quantity=1`));
    expect(exploded.status).toBe(200);
    expect(JSON.stringify(exploded.body)).toContain(spoke);
  });

  it('refuses a product as its own component', async () => {
    const widget = await item('widget');
    expect((await bom(widget, [widget])).status).toBe(422);
  });

  it('refuses cycles through sub-assemblies', async () => {
    const [a, b] = [await item('cycle-a'), await item('cycle-b')];
    const aBom = await bom(a, [b]);
    await h.as(planner).post(mfg(`/boms/${aBom.body.id}/activate`), {});
    const bBom = await bom(b, [a]);
    const activated = bBom.status === 201 ? await h.as(planner).post(mfg(`/boms/${bBom.body.id}/activate`), {}) : bBom;
    expect(activated.status).toBe(409);
    expect(activated.body.code).toBe('MFG_BOM_CYCLE');
  });

  it('keeps BOMs inside their workspace', async () => {
    const [p, c] = [await item('iso-p'), await item('iso-c')];
    const created = await bom(p, [c]);
    expect((await h.as(h.admin).get(mfg(`/boms/${created.body.id}`, h.otherWorkspaceId))).status).toBe(404);
    expect((await h.as(h.admin).delete(mfg(`/boms/${created.body.id}`, h.otherWorkspaceId))).status).toBe(404);
    const foreign = await h.as(h.admin).post(mfg('/boms', h.otherWorkspaceId), { itemId: p, components: [{ itemId: c, quantity: 1 }] });
    expect([404, 422]).toContain(foreign.status);
  });
});
