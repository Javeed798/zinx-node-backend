import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let seller: TestUser;
let employee: TestUser;

const crm = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/crm${rest}`;

beforeAll(async () => {
  h = await createHarness();
  seller = await h.seedUser({ label: 'crm-assistant', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  employee = await h.seedUser({ label: 'crm-assistant-employee', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

describe('crm assistant', () => {
  it('scores leads and deals, summarizes the pipeline, and answers from workspace data', async () => {
    const leadName = `Assistant Lead ${Date.now()}`;
    const createdLead = await h.as(seller).post(crm('/leads'), {
      firstName: 'Assistant',
      lastName: leadName,
      companyName: 'Northwind',
      email: h.uniqueEmail('assistant-lead'),
      source: 'Website',
      status: 'qualified',
    });
    expect(createdLead.status).toBe(201);

    const dealName = `Assistant Deal ${Date.now()}`;
    const createdDeal = await h.as(seller).post(crm('/deals'), { name: dealName, amount: 42000 });
    expect(createdDeal.status).toBe(200);

    const desk = await h.as(seller).get(crm('/assistant'));
    expect(desk.status).toBe(200);
    expect(desk.body.pipeline.openDeals).toBeGreaterThan(0);
    expect(desk.body.hotLeads.some((row: { name: string }) => row.name.includes(leadName))).toBe(true);
    expect(desk.body.hotLeads.find((row: { name: string }) => row.name.includes(leadName)).score).toBeGreaterThan(0);

    const summary = await h.as(seller).post(crm('/assistant/summaries'), { target: 'pipeline' });
    expect(summary.status).toBe(200);
    expect(summary.body.summary).toMatch(/open deals/);

    const leadId = createdLead.body.id as string;
    const leadSummary = await h.as(seller).post(crm('/assistant/summaries'), { target: 'lead', id: leadId });
    expect(leadSummary.status).toBe(200);
    expect(leadSummary.body.summary).toContain(leadName);
    expect(leadSummary.body.score).toBeGreaterThan(0);

    const pipeline = await h.as(seller).post(crm('/assistant/ask'), { question: 'How much is the open pipeline?' });
    expect(pipeline.status).toBe(200);
    expect(pipeline.body.intent).toBe('pipeline');
    expect(pipeline.body.answer).toMatch(/open deals/);

    const health = await h.as(seller).post(crm('/assistant/ask'), { question: 'Which deals are at risk?' });
    expect(health.status).toBe(200);
    expect(health.body.intent).toBe('deal_health');
    expect(health.body.answer.length).toBeGreaterThan(10);

    const named = await h.as(seller).post(crm('/assistant/ask'), { question: `Tell me about ${dealName}` });
    expect(named.status).toBe(200);
    expect(named.body.answer).toContain(dealName);

    const again = await h.as(seller).get(crm('/assistant'));
    expect(again.body.recent.length).toBeGreaterThan(0);
  });

  it('rejects a short question and hides the assistant from employees', async () => {
    expect((await h.as(seller).post(crm('/assistant/ask'), { question: 'hi' })).status).toBe(422);
    expect((await h.as(employee).get(crm('/assistant'))).status).toBe(403);
    expect((await h.anon.get(crm('/assistant'))).status).toBe(401);
  });
});
