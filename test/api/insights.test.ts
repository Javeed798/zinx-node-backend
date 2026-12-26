import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assessGoal, periodOf } from '../../src/insights/insights.service.js';
import { METRIC_BY_KEY } from '../../src/insights/metrics.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let lead: TestUser;
let peer: TestUser;
let member: TestUser;

const ins = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/insights${rest}`;

beforeAll(async () => {
  h = await createHarness();
  for (const key of ['ins', 'sls', 'svc']) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [h.workspaceId, key]);
  }
  lead = await h.seedUser({ label: 'ins-lead', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  peer = await h.seedUser({ label: 'ins-peer', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  member = await h.seedUser({ label: 'ins-member', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

describe('metric catalog and overview', () => {
  it('lists only metrics for enabled products the viewer can read', async () => {
    const res = await h.as(lead).get(ins('/metrics'));
    expect(res.status).toBe(200);
    const keys = res.body.metrics.map((m: { key: string }) => m.key);
    expect(keys).toContain('sales.revenue');
    expect(keys).toContain('service.tickets_opened');
    expect(keys.some((k: string) => k.startsWith('mfg.'))).toBe(false);
  });

  it('computes every visible metric for each preset range', async () => {
    for (const range of ['month', 'last_month', 'quarter', 'last_30', 'last_90', 'ytd']) {
      const res = await h.as(lead).get(ins(`/overview?range=${range}`));
      expect(res.status, range).toBe(200);
      expect(res.body.modules.length).toBeGreaterThan(0);
    }
    const custom = await h.as(lead).get(ins('/overview?range=custom&from=2026-01-01&to=2026-03-31'));
    expect(custom.status).toBe(200);
    expect((await h.as(lead).get(ins('/overview?range=custom&from=2026-03-01&to=2026-01-01'))).status).toBe(422);
  });

  it('keeps members without Insights access out', async () => {
    expect((await h.as(member).get(ins('/overview'))).status).toBe(403);
  });
});

describe('dashboards', () => {
  it('keeps private dashboards private and lets only the owner change them', async () => {
    const created = await h.as(lead).post(ins('/dashboards'), {
      name: 'E2E weekly',
      tiles: [{ metric: 'sales.revenue', view: 'trend' }, { metric: 'service.backlog', view: 'number' }],
    });
    expect(created.status).toBe(201);
    expect(created.body.tiles).toHaveLength(2);
    expect(created.body.tiles[0].series).toHaveLength(12);

    expect((await h.as(peer).get(ins(`/dashboards/${created.body.id}`))).status).toBe(404);
    const shared = await h.as(lead).patch(ins(`/dashboards/${created.body.id}`), { isShared: true });
    expect(shared.status).toBe(200);
    const seen = await h.as(peer).get(ins(`/dashboards/${created.body.id}`));
    expect(seen.status).toBe(200);
    expect(seen.body.canEdit).toBe(false);
    expect((await h.as(peer).patch(ins(`/dashboards/${created.body.id}`), { name: 'Hijacked' })).status).toBe(403);

    expect((await h.as(lead).post(ins('/dashboards'), { name: 'Bad', tiles: [{ metric: 'nope.metric' }] })).status).toBe(422);
    expect((await h.as(lead).delete(ins(`/dashboards/${created.body.id}`))).status).toBe(200);
    expect((await h.as(lead).get(ins(`/dashboards/${created.body.id}`))).status).toBe(404);
  });
});

describe('goals', () => {
  it('tracks a goal through check-in, close and reopen', async () => {
    const created = await h.as(lead).post(ins('/goals'), {
      metricKey: 'service.tickets_opened',
      name: 'E2E ticket intake',
      target: 10,
      startDate: '2026-01-01',
      endDate: '2099-12-31',
    });
    expect(created.status).toBe(201);
    expect(created.body.ownerId).toBe(lead.id);
    expect(created.body.metric.key).toBe('service.tickets_opened');
    expect(created.body.value).not.toBeUndefined();

    const checkin = await h.as(lead).post(ins(`/goals/${created.body.id}/checkins`), { confidence: 'at_risk', note: 'E2E slow start' });
    expect(checkin.status).toBe(201);
    expect(checkin.body.checkins).toHaveLength(1);
    expect(checkin.body.lastConfidence).toBe('at_risk');

    const closed = await h.as(lead).post(ins(`/goals/${created.body.id}/close`));
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    expect((await h.as(lead).patch(ins(`/goals/${created.body.id}`), { target: 20 })).status).toBe(422);
    expect((await h.as(lead).post(ins(`/goals/${created.body.id}/checkins`), { confidence: 'on_track' })).status).toBe(422);

    const reopened = await h.as(lead).post(ins(`/goals/${created.body.id}/reopen`));
    expect(reopened.body.status).toBe('active');
    expect(reopened.body.finalValue).toBeNull();

    const active = await h.as(lead).get(ins('/goals?status=active&mine=true'));
    expect(active.body.items.some((g: { id: string }) => g.id === created.body.id)).toBe(true);
  });

  it('validates goal windows, metrics and owners', async () => {
    const base = { metricKey: 'sales.revenue', name: 'E2E revenue', target: 1000, startDate: '2026-01-01', endDate: '2026-03-31' };
    expect((await h.as(lead).post(ins('/goals'), { ...base, endDate: '2025-12-31' })).status).toBe(422);
    expect((await h.as(lead).post(ins('/goals'), { ...base, metricKey: 'mfg.scrap_rate' })).status).toBe(422);
    expect((await h.as(lead).post(ins('/goals'), { ...base, ownerId: '00000000-0000-4000-8000-000000000000' })).status).toBe(422);
    expect((await h.as(lead).post(ins('/goals'), { ...base, ownerId: peer.id })).status).toBe(201);
  });

  it('is invisible from another workspace', async () => {
    const created = await h.as(lead).post(ins('/goals'), { metricKey: 'sales.revenue', name: 'E2E isolated', target: 5, startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(created.status).toBe(201);
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'ins') ON CONFLICT DO NOTHING`, [h.otherWorkspaceId]);
    expect((await h.as(h.admin).get(ins(`/goals/${created.body.id}`, h.otherWorkspaceId))).status).toBe(404);
  });
});

describe('period and pacing maths', () => {
  it('compares a partial month with the same days of the month before', () => {
    expect(periodOf({ range: 'month' }, '2026-03-10')).toMatchObject({ from: '2026-03-01', to: '2026-03-11', prevFrom: '2026-02-01', prevTo: '2026-02-11' });
    expect(periodOf({ range: 'last_month' }, '2026-03-31')).toMatchObject({ from: '2026-02-01', to: '2026-03-01', prevFrom: '2026-01-01', prevTo: '2026-01-29' });
    expect(periodOf({ range: 'quarter' }, '2026-05-15')).toMatchObject({ from: '2026-04-01', prevFrom: '2026-01-01' });
  });

  it('paces running totals against elapsed time', () => {
    const revenue = METRIC_BY_KEY.get('sales.revenue')!;
    const goal = { target: 1000, baseline: null, startDate: '2026-01-01', endDate: '2026-01-10' };
    expect(assessGoal(revenue, goal, 500, '2026-01-05').state).toBe('on_track');
    expect(assessGoal(revenue, goal, 200, '2026-01-05').state).toBe('behind');
    expect(assessGoal(revenue, goal, 1000, '2026-01-05').state).toBe('achieved');
    expect(assessGoal(revenue, goal, 900, '2026-01-11').state).toBe('missed');
  });
});
