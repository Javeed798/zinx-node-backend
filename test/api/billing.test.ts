import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

describe('billing entitlements', () => {
  it('exposes the INR catalog and the organization subscription', async () => {
    const catalog = await h.as(h.admin).get('/api/v1/billing/catalog');
    expect(catalog.status).toBe(200);
    expect(catalog.body.plans.map((plan: { id: string }) => plan.id)).toEqual(['starter', 'growth', 'scale', 'enterprise']);
    const sub = await h.as(h.member).get('/api/v1/billing/subscription');
    expect(sub.status).toBe(200);
    expect(sub.body.access).toBe(true);
    expect(sub.body.planId).toBe('enterprise');
  });

  it('blocks tenant product edits and keeps modules on the plan', async () => {
    const denied = await h.as(h.admin).put(`/api/v1/workspaces/${h.workspaceId}/products`, { products: ['wrk'] });
    expect(denied.status).toBe(403);
    const listed = await h.as(h.admin).get(`/api/v1/workspaces/${h.workspaceId}/products`);
    expect(listed.status).toBe(200);
    expect(listed.body.products).toContain('crm');
    expect(listed.body.products).toContain('fin');
  });

  it('activates a paid plan through the PayU stub and rejects a replay as already paid', async () => {
    const checkout = await h.as(h.admin).post('/api/v1/billing/checkout', { planId: 'growth' });
    expect(checkout.status).toBe(201);
    expect(checkout.body.mode).toBe('stub');
    const paid = await h.as(h.admin).post('/api/v1/billing/stub/pay', { txnid: checkout.body.txnid });
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe('paid');
    const sub = await h.as(h.admin).get('/api/v1/billing/subscription');
    expect(sub.body.planId).toBe('growth');
    expect(sub.body.products).toContain('peo');
    expect(sub.body.products).not.toContain('fin');
    const people = await h.as(h.admin).get(`/api/v1/workspaces/${h.workspaceId}/people/employees`);
    expect([200, 403]).toContain(people.status);
    const finance = await h.as(h.admin).get(`/api/v1/workspaces/${h.workspaceId}/finance/dashboard`);
    expect(finance.status).toBe(403);
    expect(finance.body.code).toBe('PRODUCT_DISABLED');
    const replay = await h.anon.post('/api/v1/public/billing/payu/webhook', {
      txnid: checkout.body.txnid,
      status: 'success',
      amount: String(checkout.body.amount.total),
    });
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe('paid');
    await h.db.query(
      `UPDATE billing_subscriptions SET plan_id = 'enterprise', status = 'active', source = 'complimentary',
              current_period_end = now() + interval '30 days', complimentary_until = now() + interval '30 days'
        WHERE organization_id = $1`,
      [h.organizationId],
    );
    await h.db.query(
      `INSERT INTO core_workspace_products (workspace_id, product_key)
       SELECT w.id, p.product_key FROM core_workspaces w
       CROSS JOIN billing_plan_products p
       WHERE w.id = ANY($1::uuid[]) AND p.plan_id = 'enterprise'
       ON CONFLICT DO NOTHING`,
      [[h.workspaceId, h.otherWorkspaceId]],
    );
  });

  it('locks product APIs after the subscription expires', async () => {
    await h.db.query(
      `UPDATE billing_subscriptions SET status = 'expired', current_period_end = now() - interval '1 day', complimentary_until = now() - interval '1 day'
        WHERE organization_id = $1`,
      [h.organizationId],
    );
    const crm = await h.as(h.admin).get(`/api/v1/workspaces/${h.workspaceId}/crm/companies`);
    expect(crm.status).toBe(403);
    expect(crm.body.code).toBe('SUBSCRIPTION_REQUIRED');
    const billing = await h.as(h.admin).get('/api/v1/billing/subscription');
    expect(billing.status).toBe(200);
    expect(billing.body.access).toBe(false);
    await h.db.query(
      `UPDATE billing_subscriptions SET plan_id = 'enterprise', status = 'active', source = 'complimentary',
              current_period_end = now() + interval '30 days', complimentary_until = now() + interval '30 days'
        WHERE organization_id = $1`,
      [h.organizationId],
    );
    await h.db.query(
      `INSERT INTO core_workspace_products (workspace_id, product_key)
       SELECT w.id, p.product_key FROM core_workspaces w
       CROSS JOIN billing_plan_products p
       WHERE w.organization_id = $1 AND p.plan_id = 'enterprise'
       ON CONFLICT DO NOTHING`,
      [h.organizationId],
    );
  });
});
