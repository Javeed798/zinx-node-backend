import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let agent: TestUser;
let reader: TestUser;
let companyId: string;

const svc = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/service${rest}`;

async function ticket(extra: Record<string, unknown> = {}) {
  const res = await h.as(agent).post(svc('/tickets'), { subject: 'E2E printer jams', companyId, priority: 'high', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; number: string; status: string; firstResponseDueAt: string; resolutionDueAt: string; slaPolicyId: string | null };
}

beforeAll(async () => {
  h = await createHarness();
  agent = await h.seedUser({ label: 'svc-agent', roles: ['support'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  reader = await h.seedUser({ label: 'svc-reader', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Service Customer' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  if (h) {
    await h.db.query(`DELETE FROM svc_tickets WHERE workspace_id = ANY($1)`, [[h.workspaceId, h.otherWorkspaceId]]);
    await h.db.query(`DELETE FROM svc_kb_articles WHERE workspace_id = ANY($1)`, [[h.workspaceId, h.otherWorkspaceId]]);
    await h.db.query(`DELETE FROM svc_sla_policies WHERE workspace_id = ANY($1)`, [[h.workspaceId, h.otherWorkspaceId]]);
  }
  await h?.close();
});

describe('access', () => {
  it('keeps the desk away from plain employees and lets managers only read', async () => {
    expect((await h.anon.get(svc('/tickets'))).status).toBe(401);
    expect((await h.as(h.member).get(svc('/tickets'))).status).toBe(403);
    expect((await h.as(h.member).post(svc('/tickets'), { subject: 'nope', requesterName: 'x' })).status).toBe(403);
    expect((await h.as(reader).get(svc('/tickets'))).status).toBe(200);
    expect((await h.as(reader).post(svc('/tickets'), { subject: 'nope', requesterName: 'x' })).status).toBe(403);
  });

  it('serves the dashboard and lookups', async () => {
    for (const path of ['/dashboard', '/lookups/customers', '/lookups/members', '/lookups/items', '/lookups/policies', '/slas', '/articles']) {
      expect((await h.as(agent).get(svc(path))).status, path).toBe(200);
    }
  });

  it('requires someone to have raised the ticket', async () => {
    expect((await h.as(agent).post(svc('/tickets'), { subject: 'Nobody asked' })).status).toBe(422);
  });
});

describe('SLA policies', () => {
  it('targets tickets from the account policy before the default', async () => {
    const def = await h.as(h.admin).post(svc('/slas'), {
      name: 'E2E standard',
      targets: [{ priority: 'high', firstResponseMinutes: 240, resolutionMinutes: 1440 }],
    });
    expect(def.status).toBe(201);
    expect(def.body.isDefault).toBe(true);

    const premium = await h.as(h.admin).post(svc('/slas'), {
      name: 'E2E premium',
      companyIds: [companyId],
      targets: [{ priority: 'high', firstResponseMinutes: 30, resolutionMinutes: 120 }],
    });
    expect(premium.status).toBe(201);

    const t = await ticket();
    expect(t.slaPolicyId).toBe(premium.body.id);
    const minutes = (Date.parse(t.firstResponseDueAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(25);
    expect(minutes).toBeLessThan(31);

    const anon = await ticket({ companyId: null, requesterEmail: 'walkin@example.com' });
    expect(anon.slaPolicyId).toBe(def.body.id);

    const bad = await h.as(h.admin).post(svc('/slas'), {
      name: 'E2E broken',
      targets: [{ priority: 'low', firstResponseMinutes: 600, resolutionMinutes: 60 }],
    });
    expect(bad.status).toBe(422);
    expect((await h.as(h.admin).delete(svc(`/slas/${def.body.id}`))).status).toBe(409);
  });
});

describe('ticket lifecycle', () => {
  it('stops the response clock on a public reply, not on a note', async () => {
    const t = await ticket();
    expect(t.status).toBe('new');

    const note = await h.as(agent).post(svc(`/tickets/${t.id}/replies`), { body: 'Checking logs', internal: true });
    expect(note.status).toBe(200);
    expect(note.body.firstRespondedAt).toBeNull();
    expect(note.body.status).toBe('new');

    const reply = await h.as(agent).post(svc(`/tickets/${t.id}/replies`), { body: 'We are on it' });
    expect(reply.body.firstRespondedAt).not.toBeNull();
    expect(reply.body.status).toBe('open');
    expect(reply.body.responseSla).toBe('met');
  });

  it('pauses the resolution clock while pending and closes for good', async () => {
    const t = await ticket();
    const pending = await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'pending' });
    expect(pending.body.pausedAt).not.toBeNull();

    await h.db.query(`UPDATE svc_tickets SET paused_at = paused_at - interval '2 hours' WHERE id = $1`, [t.id]);
    const open = await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'open' });
    expect(open.body.pausedAt).toBeNull();
    expect(open.body.pausedMinutes).toBeGreaterThanOrEqual(120);
    const pushed = (Date.parse(open.body.resolutionDueAt) - Date.parse(t.resolutionDueAt)) / 60_000;
    expect(pushed).toBeGreaterThanOrEqual(119);

    expect((await h.as(agent).post(svc(`/tickets/${t.id}/rating`), { satisfaction: 5 })).status).toBe(409);
    await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'resolved' });
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/rating`), { satisfaction: 4 })).body.satisfaction).toBe(4);

    await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'closed' });
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/replies`), { body: 'late' })).status).toBe(409);
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'resolved' })).status).toBe(409);
    const reopened = await h.as(agent).post(svc(`/tickets/${t.id}/status`), { status: 'open' });
    expect(reopened.body.status).toBe('open');
    expect(reopened.body.resolvedAt).toBeNull();
  });

  it('re-targets the SLA when priority changes and shows in the queue', async () => {
    const t = await ticket({ priority: 'low' });
    const urgent = await h.as(agent).patch(svc(`/tickets/${t.id}`), { priority: 'urgent', assigneeId: agent.id });
    expect(urgent.status).toBe(200);
    expect(urgent.body.status).toBe('open');
    expect(Date.parse(urgent.body.resolutionDueAt)).toBeLessThan(Date.parse(t.resolutionDueAt));

    const mine = await h.as(agent).get(svc('/tickets?view=mine'));
    expect(mine.body.items.some((x: { id: string }) => x.id === t.id)).toBe(true);
    expect(mine.body.counts.mine).toBeGreaterThanOrEqual(1);
  });

  it('is invisible from another workspace', async () => {
    const t = await ticket();
    expect((await h.as(h.admin).get(svc(`/tickets/${t.id}`, h.otherWorkspaceId))).status).toBe(404);
  });
});

describe('knowledge base', () => {
  it('publishes, finds and links articles', async () => {
    const draft = await h.as(agent).post(svc('/articles'), { title: 'E2E clearing a paper jam', body: 'Open tray two and pull gently.', tags: ['Printer'] });
    expect(draft.status).toBe(201);
    expect(draft.body.status).toBe('draft');
    expect(draft.body.tags).toEqual(['printer']);

    expect((await h.as(reader).get(svc(`/articles/${draft.body.id}`))).status).toBe(404);

    const published = await h.as(agent).patch(svc(`/articles/${draft.body.id}`), { status: 'published' });
    expect(published.body.publishedAt).not.toBeNull();

    const found = await h.as(agent).get(svc('/articles?q=paper%20jam'));
    expect(found.body.items[0]?.id).toBe(draft.body.id);

    const t = await ticket();
    const linked = await h.as(agent).post(svc(`/tickets/${t.id}/articles`), { articleId: draft.body.id });
    expect(linked.body.articles).toHaveLength(1);
    const again = await h.as(agent).post(svc(`/tickets/${t.id}/articles`), { articleId: draft.body.id });
    expect(again.body.events.filter((e: { kind: string }) => e.kind === 'link')).toHaveLength(1);
  });
});
