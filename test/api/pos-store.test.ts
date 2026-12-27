import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let cashier: TestUser;
let employee: TestUser;

const pos = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/pos${rest}`;
const store = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/store${rest}`;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'pos'), ($1, 'shp') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
  cashier = await h.seedUser({
    label: 'pos-cashier',
    roles: ['admin'],
    memberships: [{ workspaceId: h.workspaceId, role: 'admin' }],
  });
  employee = await h.seedUser({
    label: 'pos-employee',
    roles: ['member'],
    memberships: [{ workspaceId: h.workspaceId, role: 'member' }],
  });
});

afterAll(async () => {
  await h?.close();
});

describe('point of sale and storefront', () => {
  it('rings a discounted sale, voids it, and closes the till with a cash variance', async () => {
    const product = await h.as(cashier).post(`/api/v1/workspaces/${h.workspaceId}/crm/products`, {
      name: `Till mug ${Date.now()}`,
      sku: `MUG-${Date.now()}`,
      unitPrice: 20,
      currency: 'USD',
    });
    expect(product.status).toBe(201);

    const register = await h.as(cashier).post(pos('/registers'), { name: `Front ${Date.now()}`, location: 'Lobby' });
    expect(register.status).toBe(201);

    const session = await h.as(cashier).post(pos('/sessions'), { registerId: register.body.id, openingCash: 50 });
    expect(session.status).toBe(201);

    const sale = await h.as(cashier).post(pos('/orders'), {
      sessionId: session.body.id,
      customerName: 'Walk-in',
      paymentMethod: 'cash',
      discount: 5,
      tax: 1.5,
      lines: [{ productId: product.body.id, quantity: 2 }],
    });
    expect(sale.status).toBe(201);
    expect(sale.body.subtotal).toBe(40);
    expect(sale.body.total).toBe(36.5);
    expect(sale.body.invoiceId).toBeTruthy();
    expect(sale.body.salesOrderId).toBeTruthy();

    const receipt = await h.as(cashier).get(pos(`/orders/${sale.body.id}`));
    expect(receipt.status).toBe(200);
    expect(receipt.body.lines).toHaveLength(1);
    expect(receipt.body.lines[0].unitPrice).toBe(20);

    const voided = await h.as(cashier).post(pos(`/orders/${sale.body.id}/void`), { reason: 'Customer changed mind' });
    expect(voided.status).toBe(200);
    expect(voided.body.status).toBe('void');

    const kept = await h.as(cashier).post(pos('/orders'), {
      sessionId: session.body.id,
      paymentMethod: 'cash',
      lines: [{ productId: product.body.id, quantity: 1 }],
    });
    expect(kept.status).toBe(201);
    expect(kept.body.total).toBe(20);

    const closed = await h.as(cashier).post(pos(`/sessions/${session.body.id}/close`), { closingCash: 68, note: 'Short two' });
    expect(closed.status).toBe(200);
    expect(closed.body.expectedCash).toBe(70);
    expect(closed.body.variance).toBe(-2);

    expect((await h.as(employee).get(pos('/dashboard'))).status).toBe(403);
  });

  it('takes a taxed web order and lets the shopper track it', async () => {
    const product = await h.as(cashier).post(`/api/v1/workspaces/${h.workspaceId}/crm/products`, {
      name: `Shop lamp ${Date.now()}`,
      unitPrice: 100,
      currency: 'INR',
    });
    expect(product.status).toBe(201);

    const listing = await h.as(cashier).post(store('/catalog'), { productId: product.body.id, published: true, featured: true });
    expect(listing.status).toBe(201);

    const settings = await h.as(cashier).put(store('/settings'), {
      enabled: true,
      headline: 'Holqen shop',
      taxRate: 10,
      shippingFee: 25,
      currency: 'INR',
    });
    expect(settings.status).toBe(200);
    expect(settings.body.taxRate).toBe(10);

    const email = h.uniqueEmail('shopper');
    const placed = await h.anon.post(`/api/v1/public/shop/${h.workspaceId}/checkout`, {
      guestName: 'Asha Rao',
      guestEmail: email,
      guestPhone: '9999999999',
      shippingAddress: '12 Market Road',
      lines: [{ productId: product.body.id, quantity: 2 }],
    });
    expect(placed.status).toBe(201);
    expect(placed.body.subtotal).toBe(200);
    expect(placed.body.tax).toBe(20);
    expect(placed.body.shipping).toBe(25);
    expect(placed.body.total).toBe(245);
    expect(placed.body.invoiceId).toBeTruthy();

    const tracked = await h.anon.get(`/api/v1/public/shop/${h.workspaceId}/orders/${placed.body.number}?email=${encodeURIComponent(email)}`);
    expect(tracked.status).toBe(200);
    expect(tracked.body.status).toBe('placed');
    expect(tracked.body.lines[0].quantity).toBe(2);

    const hidden = await h.anon.get(`/api/v1/public/shop/${h.workspaceId}/orders/${placed.body.number}?email=other@example.com`);
    expect(hidden.status).toBe(404);

    const detail = await h.as(cashier).get(store(`/orders/${placed.body.id}`));
    expect(detail.status).toBe(200);
    expect(detail.body.guestEmail).toBe(email);

    const paid = await h.as(cashier).post(store(`/orders/${placed.body.id}/status`), { status: 'paid' });
    expect(paid.status).toBe(200);
    const bad = await h.as(cashier).post(store(`/orders/${placed.body.id}/status`), { status: 'placed' });
    expect(bad.status).toBe(409);
    const fulfilled = await h.as(cashier).post(store(`/orders/${placed.body.id}/status`), { status: 'fulfilled' });
    expect(fulfilled.status).toBe(200);
  });
});
