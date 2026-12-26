import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const auto = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/automations${rest}`;

const webhookGraph = {
  nodes: [{ id: 'hook', type: 'trigger.webhook', position: { x: 0, y: 0 }, data: {} }],
  edges: [],
};

const formGraph = {
  nodes: [
    {
      id: 'form',
      type: 'trigger.form',
      position: { x: 0, y: 0 },
      data: { formTitle: 'E2E Signup', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] },
    },
  ],
  edges: [],
};

async function createWorkflow(extra: Record<string, unknown> = {}) {
  const res = await h.as(h.admin).post(auto('/workflows'), { name: 'E2E Workflow', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string; status: string; webhookToken: string | null; formToken: string | null };
}

async function activate(workflowId: string, graph?: unknown) {
  const res = await h.as(h.admin).patch(auto(`/workflows/${workflowId}`), { status: 'active', ...(graph ? { graph } : {}) });
  expect(res.status).toBe(200);
  return res.body as { webhookToken: string | null; formToken: string | null; status: string };
}

describe('automation access', () => {
  it('requires authentication, the product and the permission', async () => {
    expect((await h.anon.get(auto('/workflows'))).status).toBe(401);
    expect((await h.as(h.member).get(auto('/workflows'))).status).toBe(403);
    expect((await h.as(h.admin).get(auto('/workflows'))).status).toBe(200);
  });

  it('serves the dashboard, catalogs and usage', async () => {
    for (const path of ['/dashboard', '/nodes/catalog', '/app-events', '/usage', '/templates', '/approvals', '/executions']) {
      const res = await h.as(h.admin).get(auto(path));
      expect(res.status, path).toBe(200);
    }
  });
});

describe('workflows', () => {
  it('creates, reads, updates, duplicates and deletes a workflow', async () => {
    const wf = await createWorkflow({ description: 'E2E desc' });
    expect(wf).toMatchObject({ name: 'E2E Workflow', status: 'draft' });

    const read = await h.as(h.admin).get(auto(`/workflows/${wf.id}`));
    expect(read.status).toBe(200);
    const list = await h.as(h.admin).get(auto('/workflows'));
    expect(JSON.stringify(list.body)).toContain(wf.id);

    const renamed = await h.as(h.admin).patch(auto(`/workflows/${wf.id}`), { name: 'E2E Renamed', scheduleIntervalMinutes: 60 });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('E2E Renamed');

    const copy = await h.as(h.admin).post(auto(`/workflows/${wf.id}/duplicate`));
    expect(copy.status).toBe(201);
    expect(copy.body.id).not.toBe(wf.id);

    expect((await h.as(h.admin).delete(auto(`/workflows/${wf.id}`))).status).toBe(204);
    expect((await h.as(h.admin).get(auto(`/workflows/${wf.id}`))).status).toBe(404);
  });

  it('validates input', async () => {
    expect((await h.as(h.admin).post(auto('/workflows'), { name: '' })).status).toBe(422);
    expect((await h.as(h.admin).post(auto('/workflows'), { name: 'E2E', status: 'paused' })).status).toBe(422);
    expect((await h.as(h.admin).post(auto('/workflows'), { name: 'E2E', graph: { nodes: [{ id: 1 }], edges: [] } })).status).toBe(422);
    expect((await h.as(h.admin).get(auto(`/workflows/${MISSING}`))).status).toBe(404);
    expect((await h.as(h.admin).patch(auto(`/workflows/${MISSING}`), { name: 'x' })).status).toBe(404);
  });

  it('keeps workflows inside their workspace', async () => {
    const wf = await createWorkflow();
    expect((await h.as(h.admin).get(auto(`/workflows/${wf.id}`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('runs a workflow manually and records the execution', async () => {
    const wf = await createWorkflow();
    const run = await h.as(h.admin).post(auto(`/workflows/${wf.id}/execute`), { triggerData: { hello: 'world' } });
    expect([200, 201, 202]).toContain(run.status);
    const executions = await h.as(h.admin).get(auto('/executions'));
    expect(JSON.stringify(executions.body)).toContain(wf.id);
  });

  it('publishes and restores versions', async () => {
    const wf = await createWorkflow();
    const published = await h.as(h.admin).post(auto(`/workflows/${wf.id}/versions`), { comment: 'E2E v1' });
    expect([200, 201]).toContain(published.status);
    const versions = await h.as(h.admin).get(auto(`/workflows/${wf.id}/versions`));
    expect(versions.status).toBe(200);
    const versionId = (versions.body.items ?? versions.body)[0]?.id;
    expect(versionId).toBeDefined();
    expect((await h.as(h.admin).get(auto(`/workflows/${wf.id}/versions/${versionId}`))).status).toBe(200);
    expect([200, 201]).toContain((await h.as(h.admin).post(auto(`/workflows/${wf.id}/versions/${versionId}/restore`))).status);
  });

  it('applies bulk actions', async () => {
    const a = await createWorkflow();
    const b = await createWorkflow();
    const res = await h.as(h.admin).post(auto('/workflows/bulk'), { workflowIds: [a.id, b.id], action: 'archive' });
    expect(res.status).toBe(204);
    expect((await h.as(h.admin).get(auto(`/workflows/${a.id}`))).body.status).toBe('archived');
    expect((await h.as(h.admin).post(auto('/workflows/bulk'), { workflowIds: [], action: 'archive' })).status).toBe(422);
  });
});

describe('public webhooks and forms', () => {
  it('triggers an active webhook workflow without signing in', async () => {
    const wf = await createWorkflow({ graph: webhookGraph });
    const active = await activate(wf.id);
    expect(active.webhookToken).toEqual(expect.any(String));

    const res = await h.anon.post(auto(`/hooks/${active.webhookToken}`), { event: 'e2e' });
    expect([200, 201, 202]).toContain(res.status);
    expect((await h.anon.post(auto('/hooks/not-a-real-token'), {})).status).toBe(404);
    expect((await h.anon.post(auto(`/hooks/${active.webhookToken}`, h.otherWorkspaceId), {})).status).toBe(404);
  });

  it('stops answering once the workflow is no longer active', async () => {
    const wf = await createWorkflow({ graph: webhookGraph });
    const active = await activate(wf.id);
    await h.as(h.admin).patch(auto(`/workflows/${wf.id}`), { status: 'draft' });
    expect((await h.anon.post(auto(`/hooks/${active.webhookToken}`), {})).status).toBe(404);
  });

  it('a workflow created as active gets a webhook token', async () => {
    const wf = await createWorkflow({ graph: webhookGraph, status: 'active' });
    expect(wf.webhookToken).toEqual(expect.any(String));
  });

  it('serves and accepts a public form', async () => {
    const wf = await createWorkflow({ graph: formGraph });
    const active = await activate(wf.id);
    expect(active.formToken).toEqual(expect.any(String));

    const form = await h.anon.get(auto(`/forms/${active.formToken}`));
    expect(form.status).toBe(200);
    expect(form.body).toMatchObject({ workflowId: wf.id, title: 'E2E Signup' });

    const submitted = await h.anon.post(auto(`/forms/${active.formToken}`), { email: 'lead@api.e2e.test' });
    expect([200, 201, 202]).toContain(submitted.status);
    expect((await h.anon.get(auto('/forms/not-a-real-token'))).status).toBe(404);
  });
});

describe('credentials', () => {
  it('stores secrets without ever returning them', async () => {
    const secret = 'e2e-super-secret-api-key-123456';
    const created = await h.as(h.admin).post(auto('/credentials'), { name: 'E2E Key', type: 'apiKey', apiKey: secret, headerName: 'X-Key' });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain(secret);
    const list = await h.as(h.admin).get(auto('/credentials'));
    expect(list.status).toBe(200);
    expect(list.text).toContain(created.body.id);
    expect(list.text).not.toContain(secret);

    const stored = await h.db.query(`SELECT data::text AS data FROM automation_credentials WHERE id = $1`, [created.body.id]);
    expect(stored.rows[0]?.data).not.toContain(secret);
  });

  it('updates and deletes a credential', async () => {
    const created = await h.as(h.admin).post(auto('/credentials'), { name: 'E2E Hook', type: 'slackWebhook', webhookUrl: 'https://hooks.example.com/x' });
    const id = created.body.id;
    const renamed = await h.as(h.admin).patch(auto(`/credentials/${id}`), { name: 'E2E Hook renamed' });
    expect(renamed.status).toBe(200);
    expect((await h.as(h.admin).delete(auto(`/credentials/${id}`))).status).toBe(204);
    expect((await h.as(h.admin).patch(auto(`/credentials/${id}`), { name: 'gone' })).status).toBe(404);
  });

  it('validates credentials', async () => {
    expect((await h.as(h.admin).post(auto('/credentials'), { name: 'E2E', type: 'carrierPigeon' })).status).toBe(422);
    expect((await h.as(h.admin).post(auto('/credentials'), { name: 'E2E', webhookUrl: 'not a url' })).status).toBe(422);
    expect((await h.as(h.member).get(auto('/credentials'))).status).toBe(403);
  });
});

describe('folders, tags and data tables', () => {
  it('manages folders', async () => {
    const created = await h.as(h.admin).post(auto('/folders'), { name: 'E2E Folder' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await h.as(h.admin).patch(auto(`/folders/${id}`), { name: 'E2E Folder 2' })).status).toBe(200);
    expect(JSON.stringify((await h.as(h.admin).get(auto('/folders'))).body)).toContain('E2E Folder 2');
    expect((await h.as(h.admin).delete(auto(`/folders/${id}`))).status).toBe(204);
  });

  it('manages tags and tags a workflow', async () => {
    const tag = await h.as(h.admin).post(auto('/tags'), { name: `E2E Tag ${Date.now()}`, color: '#00ff00' });
    expect(tag.status).toBe(201);
    const wf = await createWorkflow();
    expect([200, 201, 204]).toContain((await h.as(h.admin).post(auto(`/workflows/${wf.id}/tags/${tag.body.id}`))).status);
    expect([200, 204]).toContain((await h.as(h.admin).delete(auto(`/workflows/${wf.id}/tags/${tag.body.id}`))).status);
    expect((await h.as(h.admin).patch(auto(`/tags/${tag.body.id}`), { color: '#0000ff' })).status).toBe(200);
    expect((await h.as(h.admin).delete(auto(`/tags/${tag.body.id}`))).status).toBe(204);
  });

  it('creates and lists data tables', async () => {
    const created = await h.as(h.admin).post(auto('/data-tables'), { name: 'E2E Table' });
    expect(created.status).toBe(200);
    expect(JSON.stringify((await h.as(h.admin).get(auto('/data-tables'))).body)).toContain('E2E Table');
  });
});
