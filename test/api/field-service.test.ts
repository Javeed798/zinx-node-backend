import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let agent: TestUser;
let companyId: string;
let assetId: string;

const svc = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/service${rest}`;
const supply = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'svc'), ($1, 'scm') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  agent = await h.seedUser({ label: 'field-agent', roles: ['admin'], memberships: [{ workspaceId: h.workspaceId, role: 'admin' }] });
  companyId = randomUUID();
  assetId = randomUUID();
  await h.db.query(`INSERT INTO crm_companies (id, workspace_id, name) VALUES ($1,$2,'Field Buyer')`, [companyId, h.workspaceId]);
  await h.db.query(
    `INSERT INTO peo_assets (id, workspace_id, organization_id, asset_tag, name, created_by)
     VALUES ($1,$2,$3,'FA-100','Rooftop chiller',$4)`,
    [assetId, h.workspaceId, h.organizationId, agent.id],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('field service rebuild', () => {
  it('dispatches a visit, checks in, completes with a signature, and syncs an offline action', async () => {
    const tech = await h.as(agent).post(svc('/field/technicians'), { userId: agent.id, skills: ['hvac'], region: 'West' });
    expect(tech.status, JSON.stringify(tech.body)).toBe(201);

    const created = await h.as(agent).post(svc('/field/work-orders'), {
      subject: 'Chiller not cooling',
      description: 'Supply air is warm',
      companyId,
      assetId,
      technicianId: tech.body.id,
      siteName: 'Plant room',
      scheduledStart: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toMatch(/^FSM-/);
    expect(created.body.status).toBe('scheduled');

    const dispatched = await h.as(agent).post(svc(`/field/work-orders/${created.body.id}/dispatch`), { note: 'On the way' });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    expect(dispatched.body.status).toBe('dispatched');

    const checkedIn = await h.as(agent).post(svc(`/field/work-orders/${created.body.id}/check-in`), { lat: 12.97, lng: 77.59, clientId: 'checkin-offline-1' });
    expect(checkedIn.status, JSON.stringify(checkedIn.body)).toBe(200);
    expect(checkedIn.body.status).toBe('in_progress');

    const replay = await h.as(agent).post(svc('/field/sync'), {
      actions: [{ clientId: 'checkin-offline-1', workOrderId: created.body.id, action: 'check_in', payload: { lat: 12.97, lng: 77.59 } }],
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.results[0].ok).toBe(true);

    const done = await h.as(agent).post(svc(`/field/work-orders/${created.body.id}/complete`), {
      resolution: 'Replaced the condenser fan',
      signatureName: 'Site lead',
      partsNote: 'Fan motor',
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('completed');
    expect(done.body.signatureName).toBe('Site lead');

    const board = await h.as(agent).get(svc('/field/board'));
    expect(board.status, JSON.stringify(board.body)).toBe(200);
    expect(board.body.counts.completedToday).toBeGreaterThanOrEqual(1);
  });

  it('raises a visit from a ticket, files a warranty claim, and opens maintenance from a critical meter', async () => {
    const ticket = await h.as(agent).post(svc('/tickets'), {
      subject: 'Need a site visit',
      description: 'Unit tripped overnight',
      companyId,
      channel: 'phone',
    });
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);
    const visit = await h.as(agent).post(svc(`/tickets/${ticket.body.id}/work-order`), {});
    expect(visit.status, JSON.stringify(visit.body)).toBe(201);
    expect(visit.body.number).toMatch(/^FSM-/);

    const warranty = await h.as(agent).post(svc('/warranties'), {
      serial: `SN-${Date.now()}`,
      productName: 'Rooftop chiller',
      companyId,
      assetId,
      startsOn: '2026-01-01',
      endsOn: '2027-12-31',
    });
    expect(warranty.status, JSON.stringify(warranty.body)).toBe(201);

    const claim = await h.as(agent).post(svc(`/warranties/${warranty.body.id}/claims`), {
      description: 'Compressor seized under warranty',
      raiseWorkOrder: true,
    });
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect(claim.body.workOrderNumber).toMatch(/^FSM-/);

    const contract = await h.as(agent).post(svc('/service-contracts'), {
      name: 'Gold cover',
      companyId,
      visitsIncluded: 4,
      startsOn: '2026-01-01',
      endsOn: '2026-12-31',
    });
    expect(contract.status, JSON.stringify(contract.body)).toBe(201);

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
