import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

type Checkout = { id: string; amount: number; currency: string; paid: boolean; paymentRef: string };

const STRIPE_KEY = 'sk_test_e2e';
const STRIPE_HOOK = 'whsec_e2e_secret';
const RZP_KEY = 'rzp_test_e2e';
const RZP_SECRET = 'rzp_secret_e2e';
const RZP_HOOK = 'rzp_hook_secret';

const stripeSessions = new Map<string, Checkout>();
const razorpayOrders = new Map<string, Checkout>();

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function basic(req: IncomingMessage): [string, string] {
  const raw = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
  const i = raw.indexOf(':');
  return i < 0 ? [raw, ''] : [raw.slice(0, i), raw.slice(i + 1)];
}

/** Stand-in for Stripe and Razorpay: remembers checkouts and lets a test mark one paid. */
async function startProviders(): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://providers.test');
      const [user, pass] = basic(req);
      if (url.pathname.startsWith('/v1/checkout') || url.pathname === '/v1/balance') {
        if (user !== STRIPE_KEY) return json(res, 401, { error: { message: 'Invalid API Key provided' } });
        if (url.pathname === '/v1/balance') return json(res, 200, { object: 'balance' });
        if (req.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
          const form = new URLSearchParams(await read(req));
          const id = `cs_test_${randomUUID()}`;
          stripeSessions.set(id, {
            id, amount: Number(form.get('line_items[0][price_data][unit_amount]')), currency: form.get('line_items[0][price_data][currency]') ?? 'usd',
            paid: false, paymentRef: `pi_${randomUUID()}`,
          });
          return json(res, 200, { id, url: `https://checkout.stripe.test/${id}`, status: 'open', payment_status: 'unpaid', amount_total: null, currency: null, payment_intent: null });
        }
        const s = stripeSessions.get(url.pathname.split('/').pop() ?? '');
        if (!s) return json(res, 404, { error: { message: 'No such checkout session' } });
        return json(res, 200, {
          id: s.id, url: null, status: s.paid ? 'complete' : 'open', payment_status: s.paid ? 'paid' : 'unpaid',
          amount_total: s.paid ? s.amount : null, currency: s.paid ? s.currency : null, payment_intent: s.paid ? s.paymentRef : null,
        });
      }
      if (user !== RZP_KEY || pass !== RZP_SECRET) return json(res, 401, { error: { description: 'Authentication failed' } });
      if (req.method === 'GET' && url.pathname === '/v1/orders') return json(res, 200, { items: [] });
      if (req.method === 'POST' && url.pathname === '/v1/orders') {
        const body = JSON.parse(await read(req)) as { amount: number; currency: string };
        const id = `order_${randomUUID()}`;
        razorpayOrders.set(id, { id, amount: body.amount, currency: body.currency, paid: false, paymentRef: `pay_${randomUUID()}` });
        return json(res, 200, { id, amount: body.amount, currency: body.currency, status: 'created' });
      }
      const parts = url.pathname.split('/');
      const order = razorpayOrders.get(parts[3] ?? '');
      if (!order) return json(res, 404, { error: { description: 'The id provided does not exist' } });
      if (parts[4] === 'payments') {
        return json(res, 200, { items: order.paid ? [{ id: order.paymentRef, status: 'captured', amount: order.amount, currency: order.currency }] : [] });
      }
      return json(res, 200, { id: order.id, amount: order.amount, currency: order.currency, status: order.paid ? 'paid' : 'created' });
    })().catch((error: unknown) => json(res, 500, { error: { message: String(error) } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

let providers: { base: string; close: () => Promise<void> };
let h: Harness;
let manager: TestUser;
let seller: TestUser;
let companyId: string;

const sls = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/sales${rest}`;
const desk = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/deal-desk${rest}`;
const pub = (rest: string) => `${h.baseUrl}/api/v1/public/payments${rest}`;

async function publicJson(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(pub(path), {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

async function openInvoice() {
  const sub = await h.as(manager).post(sls('/subscriptions'), {
    companyId, name: 'E2E pay plan', lines: [{ description: 'E2E pay seats', quantity: 2, unitPrice: 50, taxRate: 0 }], activate: true,
  });
  expect(sub.status).toBe(201);
  const run = await h.as(manager).post(sls('/subscriptions/billing/run'), { subscriptionIds: [sub.body.id] });
  expect(run.status).toBe(200);
  expect(run.body.invoices).toHaveLength(1);
  return run.body.invoices[0] as { id: string; number: string; total: number };
}

beforeAll(async () => {
  providers = await startProviders();
  process.env.STRIPE_API_BASE = providers.base;
  process.env.RAZORPAY_API_BASE = providers.base;
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  manager = await h.seedUser({ label: 'pay-mgr', roles: ['sales-manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  seller = await h.seedUser({ label: 'pay-rep', roles: ['sales'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const company = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/companies`, { name: 'E2E Payer Co' });
  expect(company.status).toBe(201);
  companyId = company.body.id;
});

afterAll(async () => {
  await h?.close();
  await providers?.close();
});

describe('payment gateways', () => {
  it('lets payment managers save keys and hides them from sales reps', async () => {
    expect((await h.as(seller).get(sls('/payment-gateways'))).status).toBe(403);
    expect((await h.as(manager).put(sls('/payment-gateways'), { provider: 'stripe', keyId: 'stripe', secret: 'not-a-stripe-key' })).status).toBe(422);
    const bad = await h.as(manager).put(sls('/payment-gateways'), { provider: 'stripe', keyId: 'stripe', secret: 'sk_test_wrong' });
    expect(bad.status).toBe(422);
    expect(bad.body?.code ?? (bad.body as { code?: string }).code).toBe('PAY_PROVIDER_ERROR');

    const stripe = await h.as(manager).put(sls('/payment-gateways'), {
      provider: 'stripe', keyId: 'stripe', secret: STRIPE_KEY, webhookSecret: STRIPE_HOOK,
    });
    expect(stripe.status).toBe(200);
    const rzp = await h.as(manager).put(sls('/payment-gateways'), {
      provider: 'razorpay', keyId: RZP_KEY, secret: RZP_SECRET, webhookSecret: RZP_HOOK,
    });
    expect(rzp.status).toBe(200);
    const saved = rzp.body.items.find((g: { provider: string }) => g.provider === 'stripe');
    expect(saved).toMatchObject({ configured: true, enabled: true, secretSet: true, webhookSecretSet: true });
    expect(saved.webhookUrl).toMatch(/\/api\/v1\/public\/payments\/webhooks\/stripe\/[0-9a-f-]{36}$/);
    expect(JSON.stringify(rzp.body)).not.toContain(STRIPE_KEY);
    expect(JSON.stringify(rzp.body)).not.toContain(RZP_SECRET);
  });
});

describe('invoice pay links', () => {
  it('takes a Stripe payment once, from the webhook or the customer returning', async () => {
    const invoice = await openInvoice();
    expect((await h.as(seller).post(sls(`/invoices/${invoice.id}/pay-links`), {})).status).toBe(403);
    const created = await h.as(manager).post(sls(`/invoices/${invoice.id}/pay-links`), {});
    expect(created.status).toBe(201);
    const again = await h.as(manager).post(sls(`/invoices/${invoice.id}/pay-links`), {});
    expect(again.body.id).toBe(created.body.id);
    const token = (created.body.path as string).split('/').pop()!;

    const view = await publicJson('GET', `/links/${token}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ state: 'open', invoiceNumber: invoice.number, balance: invoice.total });
    expect((view.body!.providers as { provider: string }[]).map((p) => p.provider).sort()).toEqual(['razorpay', 'stripe']);

    const checkout = await publicJson('POST', `/links/${token}/checkout`, { provider: 'stripe' });
    expect(checkout.status).toBe(200);
    expect(String(checkout.body!.redirectUrl)).toMatch(/^https:\/\/checkout\.stripe\.test\/cs_test_/);
    const sessionId = String(checkout.body!.redirectUrl).split('/').pop()!;
    const session = stripeSessions.get(sessionId)!;
    expect(session.amount).toBe(Math.round(invoice.total * 100));
    session.paid = true;

    const gateways = await h.as(manager).get(sls('/payment-gateways'));
    const hookUrl = (gateways.body.items as { provider: string; webhookUrl: string }[]).find((g) => g.provider === 'stripe')!.webhookUrl;
    const hookPath = hookUrl.slice(hookUrl.indexOf('/api/v1/public/payments') + '/api/v1/public/payments'.length);
    const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: sessionId } } });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', STRIPE_HOOK).update(`${t}.${payload}`).digest('hex');
    expect((await publicJson('POST', hookPath, payload, { 'stripe-signature': `t=${t},v1=deadbeef` })).status).toBe(401);
    const hooked = await publicJson('POST', hookPath, payload, { 'stripe-signature': `t=${t},v1=${sig}` });
    expect(hooked.status).toBe(200);
    expect(hooked.body).toMatchObject({ received: true, handled: true });

    const paid = await publicJson('GET', `/links/${token}`);
    expect(paid.body).toMatchObject({ state: 'paid', balance: 0 });
    const replay = await publicJson('POST', hookPath, payload, { 'stripe-signature': `t=${t},v1=${sig}` });
    expect(replay.status).toBe(200);

    const detail = await h.as(manager).get(sls(`/invoices/${invoice.id}`));
    expect(detail.body.status).toBe('paid');
    const online = detail.body.payments.filter((p: { method: string; status: string }) => p.method === 'online' && p.status === 'recorded');
    expect(online).toHaveLength(1);
    expect(online[0].amount).toBe(invoice.total);
    expect((await h.as(manager).post(sls(`/invoices/${invoice.id}/pay-links`), {})).status).toBe(409);
  });

  it('records a Razorpay payment when the customer returns with a signed result', async () => {
    const invoice = await openInvoice();
    const created = await h.as(manager).post(sls(`/invoices/${invoice.id}/pay-links`), {});
    const token = (created.body.path as string).split('/').pop()!;
    const checkout = await publicJson('POST', `/links/${token}/checkout`, { provider: 'razorpay' });
    expect(checkout.status).toBe(200);
    const orderId = String((checkout.body!.client as { orderId: string }).orderId);
    const order = razorpayOrders.get(orderId)!;
    order.paid = true;
    const attemptId = String(checkout.body!.attemptId);
    const forged = await publicJson('POST', `/links/${token}/attempts/${attemptId}/confirm`, {
      provider: 'razorpay', razorpayOrderId: orderId, razorpayPaymentId: order.paymentRef, razorpaySignature: '00',
    });
    expect(forged.status).toBe(401);
    const signature = createHmac('sha256', RZP_SECRET).update(`${orderId}|${order.paymentRef}`).digest('hex');
    const confirmed = await publicJson('POST', `/links/${token}/attempts/${attemptId}/confirm`, {
      provider: 'razorpay', razorpayOrderId: orderId, razorpayPaymentId: order.paymentRef, razorpaySignature: signature,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ state: 'paid' });
    const detail = await h.as(manager).get(sls(`/invoices/${invoice.id}`));
    expect(detail.body.payments.filter((p: { method: string }) => p.method === 'online')).toHaveLength(1);
  });
});

describe('quote payments', () => {
  it('bills an accepted quote and collects the payment on its pay link', async () => {
    const deal = await h.as(seller).post(`/api/v1/workspaces/${h.workspaceId}/crm/deals`, { name: 'E2E pay quote', amount: 1, companyId });
    expect(deal.status).toBe(200);
    const { rows } = await h.db.query<{ id: string }>(`SELECT id FROM crm_deals WHERE workspace_id = $1 AND name = 'E2E pay quote'`, [h.workspaceId]);
    const quote = await h.as(seller).post(desk('/quotes'), {
      name: 'E2E payable quote', dealId: rows[0]!.id, taxRate: 10, lines: [{ description: 'E2E setup', quantity: 1, unitPrice: 200 }],
    });
    expect(quote.status).toBe(201);
    const sent = await h.as(seller).post(desk(`/quotes/${quote.body.id}/send`), {});
    const quoteToken = (sent.body.quote.publicPath as string).split('/').pop()!;
    expect((await publicJson('GET', `/quotes/${quoteToken}`)).body).toMatchObject({ payable: false, paid: false });

    const accepted = await fetch(`${h.baseUrl}/api/v1/public/quotes/${quoteToken}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'E2E Buyer', email: 'buyer@e2e.test', signature: 'E2E Buyer', agree: true, optionalLineIds: [] }),
    });
    expect(accepted.status).toBe(200);
    const offer = await publicJson('GET', `/quotes/${quoteToken}`);
    expect(offer.body).toMatchObject({ payable: true, paid: false, payPath: null });

    const started = await publicJson('POST', `/quotes/${quoteToken}`);
    expect(started.status).toBe(200);
    const payPath = String(started.body!.payPath);
    const again = await publicJson('POST', `/quotes/${quoteToken}`);
    expect(again.body!.payPath).toBe(payPath);
    const token = payPath.split('/').pop()!;
    const view = await publicJson('GET', `/links/${token}`);
    expect(view.body).toMatchObject({ state: 'open', balance: 220, quoteToken });

    const checkout = await publicJson('POST', `/links/${token}/checkout`, { provider: 'stripe' });
    const session = stripeSessions.get(String(checkout.body!.redirectUrl).split('/').pop()!)!;
    session.paid = true;
    const confirmed = await publicJson('POST', `/links/${token}/attempts/${checkout.body!.attemptId}/confirm`, { provider: 'stripe' });
    expect(confirmed.body).toMatchObject({ state: 'paid', balance: 0 });
    expect((await publicJson('GET', `/quotes/${quoteToken}`)).body).toMatchObject({ payable: false, paid: true });

    const { rows: invoices } = await h.db.query<{ status: string; amount: string }>(
      `SELECT status, amount FROM crm_invoices WHERE quote_id = $1 AND deleted_at IS NULL`,
      [quote.body.id],
    );
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.status).toBe('paid');
    expect(Number(invoices[0]!.amount)).toBe(220);
  });
});
