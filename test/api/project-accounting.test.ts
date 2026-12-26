import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures, type WorkFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let f: WorkFixtures;
let finance: TestUser;
let lead: TestUser;
let employee: TestUser;
let companyId: string;

const pa = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/project-accounting${rest}`;

/** Logs approved (or submitted) time for `user` against a project straight into People timesheets. */
async function logTime(user: TestUser, projectId: string, entries: { hours: number; billable: boolean; rate?: number }[], status = 'approved') {
  const emp = await h.db.query<{ id: string }>(`SELECT id FROM peo_employees WHERE workspace_id = $1 AND user_id = $2`, [h.workspaceId, user.id]);
  let employeeId = emp.rows[0]?.id;
  if (!employeeId) {
    employeeId = randomUUID();
    await h.db.query(
      `INSERT INTO peo_employees (id, organization_id, workspace_id, user_id, first_name, last_name, email, job_title, join_date, created_by)
       VALUES ($1,$2,$3,$4,'E2E','Consultant',$5,'Consultant','2026-01-01',$6)`,
      [employeeId, h.organizationId, h.workspaceId, user.id, `${randomUUID().slice(0, 8)}@e2e.test`, h.admin.id],
    );
  }
  const sheetId = randomUUID();
  const week = status === 'approved' ? '2026-03-02' : '2026-03-09';
  await h.db.query(
    `INSERT INTO peo_timesheets (id, workspace_id, employee_id, week_start, status) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (employee_id, week_start) DO NOTHING`,
    [sheetId, h.workspaceId, employeeId, week, status],
  );
  const sheet = await h.db.query<{ id: string }>(`SELECT id FROM peo_timesheets WHERE employee_id = $1 AND week_start = $2`, [employeeId, week]);
  const ids: string[] = [];
  for (const e of entries) {
    const id = randomUUID();
    ids.push(id);
    await h.db.query(
      `INSERT INTO peo_timesheet_entries (id, workspace_id, timesheet_id, employee_id, entry_date, minutes, description, project_id, billable, hourly_rate)
       VALUES ($1,$2,$3,$4,$5,$6,'E2E work',$7,$8,$9)`,
      [id, h.workspaceId, sheet.rows[0]!.id, employeeId, week, Math.round(e.hours * 60), projectId, e.billable, e.rate ?? null],
    );
  }
  return ids;
}

beforeAll(async () => {
  h = await createHarness();
  f = await workFixtures(h);
  for (const key of ['wrk', 'sls']) {
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [h.workspaceId, key]);
  }
  finance = await h.seedUser({ label: 'pa-finance', roles: ['finance-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  lead = await h.seedUser({ label: 'pa-lead', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  employee = await h.seedUser({ label: 'pa-emp', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Project Client' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('project accounting', () => {
  it('keeps employees out', async () => {
    expect((await h.as(employee).get(pa('/projects'))).status).toBe(403);
  });

  it('tracks budget, labour and costs, then bills time and materials', async () => {
    const project = await f.createProject();
    const setup = await h.as(lead).put(pa(`/projects/${project.id}/settings`), {
      billingModel: 'time_and_materials',
      companyId,
      defaultBillRate: 100,
      defaultCostRate: 40,
      budgetHours: 20,
      taxRate: 10,
      paymentTermsDays: 14,
      budget: [
        { category: 'labor', amount: 800 },
        { category: 'travel', amount: 200 },
      ],
    });
    expect(setup.status).toBe(200);
    expect(setup.body.project.budget).toBe(1000);
    expect(setup.body.budget).toHaveLength(2);

    expect((await h.as(lead).put(pa(`/projects/${project.id}/settings`), { billingModel: 'time_and_materials' })).status).toBe(422);

    const [billableA, billableB] = await logTime(lead, project.id, [
      { hours: 3, billable: true },
      { hours: 2, billable: true, rate: 150 },
      { hours: 1, billable: false },
    ]);
    await logTime(lead, project.id, [{ hours: 4, billable: true }], 'submitted');

    const cost = await h.as(lead).post(pa(`/projects/${project.id}/costs`), {
      costDate: '2026-03-03', category: 'travel', description: 'E2E flight', amount: 100, billable: true, markupPct: 10,
    });
    expect(cost.status).toBe(201);
    const costId = cost.body.costs[0].id as string;

    const detail = await h.as(lead).get(pa(`/projects/${project.id}`));
    expect(detail.status).toBe(200);
    const p = detail.body.project;
    expect(p.hours).toBe(6);
    expect(p.pendingHours).toBe(4);
    expect(p.laborCost).toBe(240);
    expect(p.directCost).toBe(100);
    expect(p.cost).toBe(340);
    expect(p.billableTime).toBe(600);
    expect(p.unbilled).toBe(710);
    expect(p.earned).toBe(710);
    expect(p.margin).toBe(370);
    expect(detail.body.spent).toMatchObject({ labor: 240, travel: 100 });

    const ready = await h.as(lead).get(pa(`/projects/${project.id}/billable`));
    expect(ready.body.entries.map((e: { id: string }) => e.id).sort()).toEqual([billableA, billableB].sort());
    expect(ready.body.costs).toHaveLength(1);

    expect((await h.as(lead).post(pa(`/projects/${project.id}/invoices`), {})).status).toBe(403);

    const invoice = await h.as(finance).post(pa(`/projects/${project.id}/invoices`), {});
    expect(invoice.status).toBe(201);
    expect(invoice.body.total).toBe(781);
    expect(invoice.body.project.billed).toBe(710);
    expect(invoice.body.project.unbilled).toBe(0);
    const row = await h.db.query<{ status: string; company_id: string; due_on: string }>(
      `SELECT status, company_id, due_on::text FROM crm_invoices WHERE id = $1`, [invoice.body.invoiceId],
    );
    expect(row.rows[0]).toMatchObject({ status: 'sent', company_id: companyId });

    expect((await h.as(finance).post(pa(`/projects/${project.id}/invoices`), {})).body.code).toBe('PA_NOTHING_TO_BILL');
    expect((await h.as(lead).delete(pa(`/projects/${project.id}/costs/${costId}`))).status).toBe(409);

    const voided = await h.as(finance).post(`/api/v1/workspaces/${h.workspaceId}/sales/invoices/${invoice.body.invoiceId}/void`);
    expect(voided.status).toBe(200);
    const again = await h.as(lead).get(pa(`/projects/${project.id}/billable`));
    expect(again.body.entries).toHaveLength(2);

    const partial = await h.as(finance).post(pa(`/projects/${project.id}/invoices`), { entryIds: [billableA], costIds: [], groupBy: 'entry' });
    expect(partial.status).toBe(201);
    expect(partial.body.total).toBe(330);
    expect((await h.as(finance).post(pa(`/projects/${project.id}/invoices`), { entryIds: [billableA] })).body.code).toBe('PA_ENTRY_UNAVAILABLE');
  });

  it('bills a fixed fee in slices and never beyond it', async () => {
    const project = await f.createProject();
    expect((await h.as(lead).put(pa(`/projects/${project.id}/settings`), { billingModel: 'fixed_fee', companyId })).status).toBe(422);
    const setup = await h.as(lead).put(pa(`/projects/${project.id}/settings`), {
      billingModel: 'fixed_fee', companyId, fixedFee: 1000, defaultCostRate: 50, budget: [{ category: 'labor', amount: 500 }],
    });
    expect(setup.status).toBe(200);
    await logTime(lead, project.id, [{ hours: 5, billable: true }]);

    const detail = await h.as(lead).get(pa(`/projects/${project.id}`));
    expect(detail.body.project.cost).toBe(250);
    expect(detail.body.project.earned).toBe(500);

    const first = await h.as(finance).post(pa(`/projects/${project.id}/invoices`), { fee: { amount: 400, description: 'E2E milestone 1' } });
    expect(first.status).toBe(201);
    expect(first.body.project.feeBilled).toBe(400);
    expect((await h.as(finance).post(pa(`/projects/${project.id}/invoices`), { fee: { amount: 700, description: 'Too much' } })).status).toBe(422);
    expect((await h.as(finance).post(pa(`/projects/${project.id}/invoices`), { entryIds: [] })).status).toBe(422);
    const rest = await h.as(finance).post(pa(`/projects/${project.id}/invoices`), {});
    expect(rest.status).toBe(201);
    expect(rest.body.project.feeBilled).toBe(1000);
  });

  it('is invisible from another workspace', async () => {
    const project = await f.createProject();
    await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk') ON CONFLICT DO NOTHING`, [h.otherWorkspaceId]);
    expect((await h.as(h.admin).get(pa(`/projects/${project.id}`, h.otherWorkspaceId))).status).toBe(404);
  });
});
