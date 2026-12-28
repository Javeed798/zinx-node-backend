import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let agent: TestUser;
let assetId: string;

const supply = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'scm') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  agent = await h.seedUser({ label: 'meter-agent', roles: ['admin'], memberships: [{ workspaceId: h.workspaceId, role: 'admin' }] });
  assetId = randomUUID();
  await h.db.query(
    `INSERT INTO peo_assets (id, workspace_id, organization_id, asset_tag, name, created_by)
     VALUES ($1,$2,$3,'FA-100','Rooftop chiller',$4)`,
    [assetId, h.workspaceId, h.organizationId, agent.id],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('asset meters', () => {
  it('opens maintenance from a critical reading', async () => {
    const meter = await h.as(agent).post(supply('/meters'), {
      assetId,
      name: 'Runtime',
      unit: 'hours',
      warnAt: 800,
      criticalAt: 1000,
    });
    expect(meter.status, JSON.stringify(meter.body)).toBe(201);

    const reading = await h.as(agent).post(supply(`/meters/${meter.body.id}/readings`), { value: 1005, note: 'Annual hours' });
    expect(reading.status, JSON.stringify(reading.body)).toBe(201);
    expect(reading.body.condition).toBe('critical');
    expect(reading.body.maintenance?.number).toBeTruthy();

    const meters = await h.as(agent).get(supply('/meters'));
    expect(meters.status, JSON.stringify(meters.body)).toBe(200);
    expect(meters.body.some((row: { id: string; condition: string }) => row.id === meter.body.id && row.condition === 'critical')).toBe(true);
  });
});
