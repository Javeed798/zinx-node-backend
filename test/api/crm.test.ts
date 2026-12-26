import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let seller: TestUser;
let viewer: TestUser;
let employee: TestUser;
let otherSeller: TestUser;

beforeAll(async () => {
  h = await createHarness();
  seller = await h.seedUser({ label: 'crm-seller', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  viewer = await h.seedUser({ label: 'crm-viewer', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  employee = await h.seedUser({ label: 'crm-employee', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  otherSeller = await h.seedUser({
    label: 'crm-other-seller',
    roles: ['sales'],
    memberships: [{ workspaceId: h.otherWorkspaceId, role: 'member' }],
  });
});

afterAll(async () => {
  await h?.close();
});

const crm = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/crm${rest}`;

const idByName = async (table: string, name: string, column = 'name') =>
  (await h.db.query<{ id: string }>(`SELECT id FROM ${table} WHERE ${column} = $1 ORDER BY created_at DESC LIMIT 1`, [name]))
    .rows[0]?.id as string;

async function company(name: string, user = seller, workspaceId = h.workspaceId) {
  const res = await h.as(user).post(crm('/companies', workspaceId), { name });
  expect(res.status).toBe(201);
  return (res.body.id as string | undefined) ?? idByName('crm_companies', name);
}

async function deal(name: string, extra: Record<string, unknown> = {}, user = seller, workspaceId = h.workspaceId) {
  const res = await h.as(user).post(crm('/deals', workspaceId), { name, amount: 1000, ...extra });
  expect(res.status).toBe(200);
  return idByName('crm_deals', name);
}

describe('access', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get(crm('/leads'))).status).toBe(401);
  });

  it('denies CRM to plain employees and outsiders', async () => {
    expect((await h.as(employee).get(crm('/leads'))).status).toBe(403);
    expect((await h.as(employee).get(crm('/overview'))).status).toBe(403);
    expect([403, 404]).toContain((await h.as(h.outsider).get(crm('/leads'))).status);
    expect([403, 404]).toContain((await h.as(otherSeller).get(crm('/leads'))).status);
  });

  it('gives managers read-only CRM', async () => {
    expect((await h.as(viewer).get(crm('/leads'))).status).toBe(200);
    expect((await h.as(viewer).get(crm('/deals'))).status).toBe(200);
    expect((await h.as(viewer).post(crm('/leads'), { firstName: 'E2E', lastName: 'Nope' })).status).toBe(403);
    expect((await h.as(viewer).post(crm('/companies'), { name: 'E2E nope' })).status).toBe(403);
  });

  it('serves the overview, search and lookups', async () => {
    for (const path of ['/overview', '/search?q=e2e', '/lookups/industries', '/lookups/lead-sources', '/pipelines/board', '/pipelines/settings']) {
      expect((await h.as(seller).get(crm(path))).status, path).toBe(200);
    }
  });
});

describe('leads', () => {
  it('creates, updates, lists and deletes a lead', async () => {
    const created = await h.as(seller).post(crm('/leads'), {
      firstName: 'E2E',
      lastName: 'Lead',
      email: 'lead@api.e2e.test',
      companyName: 'E2E Lead Co',
    });
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    expect(created.body).toMatchObject({ firstName: 'E2E', status: 'new' });

    const updated = await h.as(seller).patch(crm(`/leads/${id}`), { status: 'qualified', score: 70 });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ status: 'qualified', score: 70 });

    const list = await h.as(seller).get(crm('/leads?q=lead@api.e2e.test'));
    expect(list.body.items.map((l: { id: string }) => l.id)).toContain(id);

    expect((await h.as(seller).delete(crm(`/leads/${id}`))).status).toBe(204);
    expect((await h.as(seller).get(crm(`/leads/${id}`))).status).toBe(404);
  });

  it('validates leads', async () => {
    expect((await h.as(seller).post(crm('/leads'), { firstName: 'E2E' })).status).toBe(422);
    expect((await h.as(seller).post(crm('/leads'), { firstName: 'E2E', lastName: 'x', email: 'nope' })).status).toBe(422);
    expect((await h.as(seller).post(crm('/leads'), { firstName: 'E2E', lastName: 'x', score: 500 })).status).toBe(422);
  });

  it('converts a lead into a contact, company and deal exactly once', async () => {
    const created = await h.as(seller).post(crm('/leads'), {
      firstName: 'E2E',
      lastName: 'Convert',
      email: 'convert@api.e2e.test',
      companyName: 'E2E Convert Co',
    });
    const id: string = created.body.id;
    expect((await h.as(seller).get(crm(`/leads/${id}/convert-preview`))).status).toBe(200);

    const converted = await h.as(seller).post(crm(`/leads/${id}/convert`), {
      createCompany: true,
      createDeal: true,
      dealName: 'E2E Convert deal',
      dealAmount: 5000,
    });
    expect(converted.status).toBe(200);
    expect(await idByName('crm_contacts', 'convert@api.e2e.test', 'email')).toBeTruthy();
    expect(await idByName('crm_deals', 'E2E Convert deal')).toBeTruthy();

    expect((await h.as(seller).post(crm(`/leads/${id}/convert`), {})).status).toBe(409);
    expect((await h.as(seller).patch(crm(`/leads/${id}`), { status: 'new' })).status).toBe(409);
  });

  it('keeps leads inside their workspace', async () => {
    const created = await h.as(seller).post(crm('/leads'), { firstName: 'E2E', lastName: 'Private' });
    const id: string = created.body.id;
    expect([403, 404]).toContain((await h.as(otherSeller).get(crm(`/leads/${id}`, h.otherWorkspaceId))).status);
    expect([403, 404]).toContain(
      (await h.as(otherSeller).patch(crm(`/leads/${id}`, h.otherWorkspaceId), { lastName: 'Owned' })).status,
    );
    expect((await h.as(seller).get(crm(`/leads/${id}`))).body.lastName).toBe('Private');
  });
});

describe('public lead capture', () => {
  it('captures leads through a published form token', async () => {
    const created = await h.as(seller).post(crm('/lead-forms'), { name: 'E2E form', slug: 'e2e-form', defaultSource: 'E2E web' });
    expect(created.status).toBe(201);

    const form = await h.anon.get(crm('/lead-capture/form/e2e-form'));
    expect(form.status).toBe(200);
    expect(form.body).toMatchObject({ name: 'E2E form', slug: 'e2e-form' });
    const token: string = form.body.publicToken;

    const captured = await h.anon.post(
      crm('/lead-capture'),
      { firstName: 'E2E', lastName: 'Visitor', email: 'visitor@api.e2e.test' },
      { 'x-lead-form-token': token },
    );
    expect(captured.status).toBe(201);
    const lead = await h.as(seller).get(crm(`/leads/${captured.body.id}`));
    expect(lead.body).toMatchObject({ lastName: 'Visitor', source: 'E2E web', status: 'new' });
  });

  it('rejects missing or foreign tokens', async () => {
    const body = { firstName: 'E2E', lastName: 'Spam' };
    expect((await h.anon.post(crm('/lead-capture'), body)).status).toBe(422);
    expect([400, 404]).toContain((await h.anon.post(crm('/lead-capture'), body, { 'x-lead-form-token': 'bogus' })).status);
    expect(
      (await h.anon.post(crm('/lead-capture'), body, { 'x-lead-form-token': crypto.randomUUID() })).status,
    ).toBe(404);
    const token = (await h.anon.get(crm('/lead-capture/form/e2e-form'))).body.publicToken as string;
    expect((await h.anon.post(crm('/lead-capture', h.otherWorkspaceId), body, { 'x-lead-form-token': token })).status).toBe(404);
    expect((await h.anon.get(crm('/lead-capture/form/missing-form'))).status).toBe(404);
  });
});

describe('contacts and companies', () => {
  it('runs a contact through create, timeline, notes, update and delete', async () => {
    const companyId = await company('E2E Contact Parent');
    const created = await h.as(seller).post(crm('/contacts'), {
      firstName: 'E2E',
      lastName: 'Contact',
      email: 'contact@api.e2e.test',
      companyId,
    });
    expect(created.status).toBe(201);
    const id: string = created.body.id ?? (await idByName('crm_contacts', 'contact@api.e2e.test', 'email'));

    expect((await h.as(seller).get(crm(`/contacts/${id}`))).status).toBe(200);
    expect((await h.as(seller).post(crm(`/contacts/${id}/notes`), { body: 'E2E note' })).status).toBeLessThan(300);
    expect((await h.as(seller).get(crm(`/contacts/${id}/timeline`))).status).toBe(200);
    expect((await h.as(seller).get(crm('/contacts/summary'))).status).toBe(200);
    expect((await h.as(seller).get(crm('/contacts/filter-options'))).status).toBe(200);

    const updated = await h.as(seller).patch(crm(`/contacts/${id}`), { jobTitle: 'E2E buyer' });
    expect(updated.status).toBe(200);
    expect((await h.as(viewer).patch(crm(`/contacts/${id}`), { jobTitle: 'nope' })).status).toBe(403);
    expect((await h.as(seller).delete(crm(`/contacts/${id}`))).status).toBe(204);
    expect((await h.as(seller).get(crm(`/contacts/${id}`))).status).toBe(404);
  });

  it('runs a company through create, update, archive and delete', async () => {
    const id = await company('E2E Company');
    expect((await h.as(seller).get(crm(`/companies/${id}`))).body.name).toBe('E2E Company');
    expect((await h.as(seller).patch(crm(`/companies/${id}`), { lifecycleStatus: 'customer' })).status).toBe(200);
    expect((await h.as(seller).patch(crm(`/companies/${id}`), { archived: true })).status).toBe(200);
    expect((await h.as(seller).delete(crm(`/companies/${id}`))).status).toBe(204);
    expect((await h.as(seller).get(crm(`/companies/${id}`))).status).toBe(404);
    expect((await h.as(seller).post(crm('/companies'), { name: '' })).status).toBe(422);
  });

  it('keeps companies inside their workspace', async () => {
    const id = await company('E2E Company Private');
    expect([403, 404]).toContain((await h.as(otherSeller).get(crm(`/companies/${id}`, h.otherWorkspaceId))).status);
    expect([403, 404]).toContain(
      (await h.as(otherSeller).delete(crm(`/companies/${id}`, h.otherWorkspaceId))).status,
    );
  });
});

describe('deals and pipeline', () => {
  it('moves a deal through the pipeline and requires a loss reason', async () => {
    const id = await deal('E2E Pipeline deal');
    const detail = await h.as(seller).get(crm(`/deals/${id}`));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ name: 'E2E Pipeline deal', status: 'open' });

    const stages = (
      await h.db.query<{ id: string; is_won: boolean; is_lost: boolean }>(
        `SELECT id, is_won, is_lost FROM crm_pipeline_stages WHERE pipeline_id = $1`,
        [detail.body.pipelineId],
      )
    ).rows;
    const lost = stages.find((s) => s.is_lost)!;
    const won = stages.find((s) => s.is_won)!;

    expect((await h.as(seller).patch(crm(`/deals/${id}/stage`), { stageId: lost.id })).status).toBe(409);
    expect((await h.as(viewer).patch(crm(`/deals/${id}/stage`), { stageId: won.id })).status).toBe(403);
    expect((await h.as(seller).patch(crm(`/deals/${id}/stage`), { stageId: won.id })).status).toBe(200);
    expect((await h.as(seller).get(crm(`/deals/${id}`))).body.status).toBe('won');
  });

  it('updates and deletes deals', async () => {
    const id = await deal('E2E Update deal');
    const updated = await h.as(seller).patch(crm(`/deals/${id}`), { amount: 2500, forecastCategory: 'commit' });
    expect(updated.status).toBe(200);
    expect(Number((await h.as(seller).get(crm(`/deals/${id}`))).body.amount)).toBe(2500);
    expect((await h.as(seller).post(crm('/deals'), { name: 'E2E bad', amount: -1 })).status).toBe(422);
    expect((await h.as(seller).delete(crm(`/deals/${id}`))).status).toBe(204);
    expect((await h.as(seller).get(crm(`/deals/${id}`))).status).toBe(404);
  });

  it('keeps deals inside their workspace', async () => {
    const id = await deal('E2E Private deal');
    expect([403, 404]).toContain((await h.as(otherSeller).get(crm(`/deals/${id}`, h.otherWorkspaceId))).status);
    expect([403, 404]).toContain(
      (await h.as(otherSeller).patch(crm(`/deals/${id}`, h.otherWorkspaceId), { amount: 1 })).status,
    );
  });

  it('gives the first deal in a fresh workspace the default pipeline', async () => {
    const fresh = await h.seedWorkspace('crm-fresh');
    const rep = await h.seedUser({ label: 'crm-fresh-rep', roles: ['sales'], memberships: [{ workspaceId: fresh, role: 'member' }] });
    const res = await h.as(rep).post(crm('/deals', fresh), { name: 'E2E First deal', amount: 1 });
    expect(res.status).toBe(200);
  });

  it('a deal cannot point at another workspace\'s company', async () => {
    const secret = await company('E2E Secret Co');
    expect((await h.as(otherSeller).get(crm('/pipelines/board', h.otherWorkspaceId))).status).toBe(200);
    const res = await h.as(otherSeller).post(crm('/deals', h.otherWorkspaceId), {
      name: 'E2E Probe deal',
      amount: 1,
      companyId: secret,
    });
    if (res.status === 200) {
      const probeId = await idByName('crm_deals', 'E2E Probe deal');
      const probe = await h.as(otherSeller).get(crm(`/deals/${probeId}`, h.otherWorkspaceId));
      expect(probe.body.companyName).not.toBe('E2E Secret Co');
    }
    expect([403, 404, 422]).toContain(res.status);
  });
});

describe('activities, products, quotes and invoices', () => {
  it('logs and completes an activity', async () => {
    const created = await h.as(seller).post(crm('/activities'), { kind: 'call', title: 'E2E call' });
    expect(created.status).toBe(201);
    const done = await h.as(seller).patch(crm(`/activities/${created.body.id}`), { status: 'done' });
    expect(done.status).toBe(200);
    const list = await h.as(seller).get(crm('/activities?activityStatus=done'));
    expect(list.body.items.map((a: { id: string }) => a.id)).toContain(created.body.id);
  });

  it('builds a quote from catalog products and syncs the deal amount', async () => {
    const product = await h.as(seller).post(crm('/products'), { name: 'E2E Widget', unitPrice: 40, sku: 'E2E-W' });
    expect(product.status).toBe(201);
    const productId: string = product.body.id ?? (await idByName('crm_products', 'E2E Widget'));
    const dealId = await deal('E2E Quote deal');

    const quote = await h.as(seller).post(crm('/quotes'), {
      name: 'E2E Quote',
      dealId,
      lines: [
        { productId, description: 'Widgets', quantity: 3, unitPrice: 40 },
        { description: 'Setup', quantity: 1, unitPrice: 30 },
      ],
    });
    expect(quote.status).toBe(201);
    expect(Number((await h.as(seller).get(crm(`/deals/${dealId}`))).body.amount)).toBe(150);

    const quoteId: string = quote.body.id;
    expect((await h.as(seller).patch(crm(`/quotes/${quoteId}/status`), { status: 'sent' })).status).toBe(200);
    expect((await h.as(seller).post(crm('/quotes'), { name: 'E2E empty', lines: [] })).status).toBe(422);
  });

  it('issues and pays an invoice', async () => {
    const created = await h.as(seller).post(crm('/invoices'), { amount: 99, dueOn: '2027-01-31', notes: 'E2E invoice' });
    expect(created.status).toBe(201);
    const id = (await h.db.query<{ id: string }>(`SELECT id FROM crm_invoices WHERE notes = 'E2E invoice'`)).rows[0]!.id;
    expect((await h.as(seller).patch(crm(`/invoices/${id}/status`), { status: 'paid' })).status).toBe(200);
    expect((await h.as(seller).patch(crm(`/invoices/${id}/status`), { status: 'refunded' })).status).toBe(422);
  });
});

describe('sales tools', () => {
  it('serves the sales hub, worklist, forecast and leaderboard', async () => {
    for (const path of ['/sales/hub', '/sales/worklist', '/sales/forecast', '/sales/leaderboard', '/sales/goals', '/sales/sequences']) {
      expect((await h.as(seller).get(crm(path))).status, path).toBe(200);
    }
    for (const path of ['/reports/conversion', '/reports/forecast', '/reports/rep-performance', '/success/overview']) {
      expect((await h.as(seller).get(crm(path))).status, path).toBe(200);
    }
  });
});
