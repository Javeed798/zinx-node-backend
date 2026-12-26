import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures, type WorkFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let f: WorkFixtures;
let agent: TestUser;
let finance: TestUser;
let companyId: string;

const svc = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/service${rest}`;

async function ticket(extra: Record<string, unknown> = {}) {
  const res = await h.as(agent).post(svc('/tickets'), { subject: 'E2E sync keeps failing', description: 'Steps: open, sync, boom', companyId, priority: 'urgent', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; number: string };
}

beforeAll(async () => {
  h = await createHarness();
  f = await workFixtures(h);
  for (const key of ['svc', 'wrk', 'sls']) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [h.workspaceId, key]);
  }
  agent = await h.seedUser({ label: 'svc-esc-agent', roles: ['support'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  finance = await h.seedUser({ label: 'svc-esc-fin', roles: ['finance'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Escalation Customer' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  if (h) {
    await h.db.query(`DELETE FROM svc_time_entries WHERE workspace_id = ANY($1)`, [[h.workspaceId, h.otherWorkspaceId]]);
    await h.db.query(`DELETE FROM svc_ticket_tasks WHERE workspace_id = ANY($1)`, [[h.workspaceId, h.otherWorkspaceId]]);
  }
  await h?.close();
});

describe('escalating tickets to Work', () => {
  it('creates a linked task only in projects the agent is on', async () => {
    const t = await ticket();
    const project = await f.createProject();
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/escalate`), { projectId: project.id })).status).toBe(422);
    expect((await h.as(agent).get(svc('/lookups/projects'))).body.some((p: { id: string }) => p.id === project.id)).toBe(false);

    await f.addProjectMember(project.id, agent);
    expect((await h.as(agent).get(svc('/lookups/projects'))).body.some((p: { id: string }) => p.id === project.id)).toBe(true);
    const escalated = await h.as(agent).post(svc(`/tickets/${t.id}/escalate`), { projectId: project.id, note: 'E2E needs a code fix', assigneeId: agent.id });
    expect(escalated.status).toBe(201);
    expect(escalated.body.tasks).toHaveLength(1);

    const task = await h.db.query<{ name: string; description: string; priority: string; assignee_id: string }>(
      `SELECT k.name, k.description, o.code AS priority, k.assignee_id FROM prj_tasks k JOIN cfg_options o ON o.id = k.priority_id WHERE k.id = $1`,
      [escalated.body.taskId],
    );
    expect(task.rows[0]!.name).toBe(`[${t.number}] E2E sync keeps failing`);
    expect(task.rows[0]!.description).toContain('Steps: open, sync, boom');
    expect(task.rows[0]).toMatchObject({ priority: 'urgent', assignee_id: agent.id });

    const detail = await h.as(agent).get(svc(`/tickets/${t.id}`));
    expect(detail.body.tasks[0].projectId).toBe(project.id);
    expect(detail.body.status).toBe('open');
    expect(detail.body.events.some((e: { kind: string; data: { action?: string } }) => e.kind === 'link' && e.data.action === 'escalated')).toBe(true);
  });
});

describe('service time and billing', () => {
  it('logs time, bills it once, and releases it when the invoice is voided', async () => {
    const t = await ticket();
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/time`), { minutes: 90, billable: true })).status).toBe(422);
    expect((await h.as(agent).post(svc(`/tickets/${t.id}/time`), { minutes: 90, billable: true, rate: 80, description: 'E2E diagnosis' })).status).toBe(201);
    const second = await h.as(agent).post(svc(`/tickets/${t.id}/time`), { minutes: 30, billable: true, rate: 80 });
    expect(second.status).toBe(201);
    await h.as(agent).post(svc(`/tickets/${t.id}/time`), { minutes: 15, billable: false });
    expect(second.body.timeSummary).toMatchObject({ totalMinutes: 120, billableMinutes: 120, unbilled: 160 });

    const walkIn = await ticket({ companyId: null, requesterName: 'E2E walk-in' });
    expect((await h.as(agent).post(svc(`/tickets/${walkIn.id}/time`), { minutes: 10, billable: true, rate: 80 })).status).toBe(422);

    const queue = await h.as(finance).get(svc(`/billing?companyId=${companyId}`));
    expect(queue.status).toBe(200);
    expect(queue.body.canBill).toBe(true);
    expect(queue.body.customers.find((c: { companyId: string }) => c.companyId === companyId).amount).toBe(160);
    expect(queue.body.entries).toHaveLength(2);

    expect((await h.as(agent).post(svc('/billing/invoices'), { companyId })).status).toBe(403);
    const invoice = await h.as(finance).post(svc('/billing/invoices'), { companyId, taxRate: 10 });
    expect(invoice.status).toBe(201);
    expect(invoice.body).toMatchObject({ total: 176, entries: 2 });
    expect((await h.as(finance).post(svc('/billing/invoices'), { companyId })).body.code).toBe('SVC_NOTHING_TO_BILL');

    const billedEntry = (await h.as(agent).get(svc(`/tickets/${t.id}`))).body.time.find((e: { billed: boolean }) => e.billed);
    expect((await h.as(agent).delete(svc(`/tickets/${t.id}/time/${billedEntry.id}`))).status).toBe(409);

    expect((await h.as(finance).post(`/api/v1/workspaces/${h.workspaceId}/sales/invoices/${invoice.body.invoiceId}/void`)).status).toBe(200);
    expect((await h.as(finance).get(svc(`/billing?companyId=${companyId}`))).body.entries).toHaveLength(2);
    expect((await h.as(agent).delete(svc(`/tickets/${t.id}/time/${billedEntry.id}`))).status).toBe(200);
  });

  it('is invisible from another workspace', async () => {
    const t = await ticket();
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'svc') ON CONFLICT DO NOTHING`, [h.otherWorkspaceId]);
    expect((await h.as(h.admin).post(svc(`/tickets/${t.id}/time`, h.otherWorkspaceId), { minutes: 5, billable: false })).status).toBe(404);
  });
});
