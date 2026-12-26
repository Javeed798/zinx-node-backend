import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commissionOf, periodOf } from '../../src/sales/services/commissions.service.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let manager: TestUser;
let seller: TestUser;
let companyId: string;

const sls = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sales${rest}`;
const today = () => new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  manager = await h.seedUser({ label: 'com-mgr', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'com-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Commission Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
});

describe('commission maths', () => {
  it('applies the accelerator only above quota', () => {
    const plan = { baseRate: 10, quota: 1000, acceleratorRate: 20 };
    expect(commissionOf(plan, 800)).toBe(80);
    expect(commissionOf(plan, 1500)).toBe(200);
    expect(commissionOf({ ...plan, acceleratorRate: null }, 1500)).toBe(150);
    expect(commissionOf(plan, -100)).toBe(-10);
  });

  it('finds the month or quarter containing a date', () => {
    expect(periodOf('month', '2026-02-14')).toMatchObject({ start: '2026-02-01', end: '2026-02-28' });
    expect(periodOf('quarter', '2026-08-03')).toMatchObject({ start: '2026-07-01', end: '2026-09-30', label: 'Q3 2026' });
  });
});

describe('commission plans and statements', () => {
  let planId: string;

  it('lets only managers set up plans, one plan per rep', async () => {
    expect((await h.as(seller).post(sls('/commissions/plans'), { name: 'E2E nope', baseRate: 5 })).status).toBe(403);
    expect((await h.as(manager).post(sls('/commissions/plans'), { name: 'E2E bad', baseRate: 5, acceleratorRate: 10 })).status).toBe(422);
    const plan = await h.as(manager).post(sls('/commissions/plans'), {
      name: 'E2E AEs', basis: 'invoiced', period: 'month', baseRate: 10, quota: 1000, acceleratorRate: 20, userIds: [seller.id],
    });
    expect(plan.status).toBe(201);
    expect(plan.body.members).toHaveLength(1);
    planId = plan.body.id;

    const clash = await h.as(manager).post(sls('/commissions/plans'), { name: 'E2E SDRs', baseRate: 5, userIds: [seller.id] });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('SLS_REP_ON_PLAN');

    const mine = await h.as(seller).get(sls('/commissions/plans'));
    expect(mine.status).toBe(200);
    expect(mine.body.canManage).toBe(false);
    expect(mine.body.items.map((p: { id: string }) => p.id)).toEqual([planId]);
  });

  it('accrues on invoiced revenue, then locks and pays', async () => {
    const sub = await h.as(seller).post(sls('/subscriptions'), {
      companyId, name: 'E2E commissioned', activate: true, lines: [{ description: 'E2E enterprise', quantity: 1, unitPrice: 1500, taxRate: 10 }],
    });
    expect(sub.status).toBe(201);
    const run = await h.as(manager).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.body.id] });
    expect(run.body.invoices).toHaveLength(1);

    const statement = await h.as(seller).get(sls(`/commissions/statement?userId=${seller.id}&date=${today()}`));
    expect(statement.status).toBe(200);
    expect(statement.body.status).toBe('open');
    expect(statement.body.revenue).toBe(1500);
    expect(statement.body.commission).toBe(200);
    expect(statement.body.attainment).toBe(150);
    expect(statement.body.lines).toHaveLength(1);
    expect((await h.as(seller).get(sls(`/commissions/statement?userId=${manager.id}`))).status).toBe(403);

    const list = await h.as(manager).get(sls(`/commissions/statements?date=${today()}`));
    expect(list.body.items.find((i: { userId: string }) => i.userId === seller.id).commission).toBe(200);
    expect(list.body.items[0].lines).toBeUndefined();

    expect((await h.as(seller).post(sls('/commissions/statements'), { userId: seller.id })).status).toBe(403);
    const approved = await h.as(manager).post(sls('/commissions/statements'), { userId: seller.id, date: today() });
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('approved');
    expect(approved.body.lines).toHaveLength(1);
    expect((await h.as(manager).post(sls('/commissions/statements'), { userId: seller.id, date: today() })).status).toBe(409);

    const paid = await h.as(manager).post(sls(`/commissions/statements/${approved.body.statementId}/pay`), { reference: 'E2E payroll' });
    expect(paid.body.status).toBe('paid');
    expect(paid.body.reference).toBe('E2E payroll');
    expect((await h.as(manager).delete(sls(`/commissions/statements/${approved.body.statementId}`))).status).toBe(409);
  });

  it('soft-deletes plans and frees their reps', async () => {
    expect((await h.as(manager).delete(sls(`/commissions/plans/${planId}`))).status).toBe(200);
    const people = await h.as(manager).get(sls('/commissions/people'));
    expect(people.body.find((p: { id: string }) => p.id === seller.id).planId).toBeNull();
  });
});
