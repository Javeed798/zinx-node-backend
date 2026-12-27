import { type RequestHandler, Router } from 'express';

import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { DataSource } from 'typeorm';

import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { SLS_SLUGS as S } from '../sales/common.js';
import { BillingService, invoiceBody, invoiceListQuery, paymentBody, paymentListQuery } from '../sales/services/billing.service.js';
import { deliveryBody, deliveryListQuery, deliveryPatch, FulfillmentService } from '../sales/services/fulfillment.service.js';
import { applyCreditBody, creditNoteBody, creditNoteListQuery, CreditNotesService } from '../sales/services/credit-notes.service.js';
import { customerListQuery, CustomersService, termsBody } from '../sales/services/customers.service.js';
import { cancelOrderBody, confirmBody, fromQuoteBody, lookupQuery, orderBody, orderListQuery, orderPatch, OrdersService } from '../sales/services/orders.service.js';
import { priceListBody, priceListItemsBody, priceListPatch, PricingService } from '../sales/services/pricing.service.js';
import { creditReturnBody, returnBody, returnListQuery, ReturnsService } from '../sales/services/returns.service.js';
import {
  approveBody, CommissionsService, payBody, planBody, planMembersBody, planPatch, statementQuery, statementsQuery,
} from '../sales/services/commissions.service.js';
import {
  billingPreviewQuery, billingRunBody, cancelSubBody, renewSubBody, resumeSubBody, subFromQuoteBody, subLookupQuery, subscriptionBody,
  subscriptionLinesBody, subscriptionListQuery, subscriptionPatch, SubscriptionsService,
} from '../sales/services/subscriptions.service.js';
import { allocateBody, backorderQuery, BackordersService } from '../sales/services/backorders.service.js';
import { OutboundService, packBody, pickBody, waveBody, waveCancelBody, waveCandidatesQuery, waveListQuery, zoneClaimBody } from '../sales/services/outbound.service.js';
import { dropShipmentBody, dropShipOrderBody, DropShipService, fulfillmentBody, vendorLookupQuery } from '../sales/services/drop-ship.service.js';
import {
  collectionBody, collectionPatch, contractBody, decisionBody, holdBody, portalBody, promiseQuery, promoApplyBody,
  promotionBody, releaseBody, SalesDeskService, scheduleBody, settingsBody, shipOrderBody, shippingBody, standingBody, territoryBody,
  proofBody,
} from '../sales/services/desk.service.js';
import {
  SalesCommercialService, accrueBody, customerItemBody, earlyPayBody, explodeBody, kitBody, orderIncotermBody,
  orderShipToBody, orderSurchargeBody, rebateBody, reorderBody, reorderDecision, shipToBody, statementQuery as commercialStatementQuery, surchargeBody,
} from '../sales/services/commercial.service.js';
import { SalesStock } from '../sales/stock.js';
import type { PurchaseOrderService } from '../supply/services/po.service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { SupplyAccess } from '../supply/access.js';
import { StockLedger } from '../supply/ledger.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { RatePolicy } from '../platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import {
  checkoutBody, confirmBody as payConfirmBody, gatewayBody, gatewayParam, linkBody, PaymentLinksService, tokenParam,
} from '../sales/services/payment-links.service.js';
import { Argon2PasswordHasher } from '../security/argon2-password-hasher.js';
import {
  CustomerPortalService, portalAcceptBody, portalCaseBody, portalLoginBody, portalReplyBody, portalUserBody,
} from '../sales/services/customer-portal.service.js';
import { parseUuidParam } from '../http/request-params.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type SalesDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Sales product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
  /** Supply purchasing, for drop-ship purchase orders. Drop shipping is unavailable without it. */
  readonly purchaseOrders?: PurchaseOrderService;
  /** Online payments (Stripe, Razorpay). Left out, pay links are unavailable. */
  readonly payments?: { config: import('../config/app-config.js').AppConfig; secretKey: string; redisUrl?: string | null };
  /** TypeORM source for the sales desk. ORM writes records; reporting stays on SQL. */
  readonly orm?: DataSource;
};

export type SalesModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const D = AccessLevel.DELETE;

/** `/api/v1/workspaces/:workspaceId/sales` — sales orders, deliveries, customer invoices and payments received. */
export function createSalesModule(deps: SalesDeps): SalesModule {
  const access = new SupplyAccess(new PeopleAccess(deps.permissions), deps.permissions, deps.sql);
  const ledger = new StockLedger();
  const stock = new SalesStock(ledger);
  const orders = new OrdersService(deps.sql, access, stock);
  const fulfillment = new FulfillmentService(deps.sql, access, stock);
  const billing = new BillingService(deps.sql, access);
  const customers = new CustomersService(deps.sql, access);
  const pricing = new PricingService(deps.sql, access);
  const returns = new ReturnsService(deps.sql, access, ledger);
  const creditNotes = new CreditNotesService(deps.sql, access);
  const subscriptions = new SubscriptionsService(deps.sql, access);
  const commissions = new CommissionsService(deps.sql, access);
  const dropShip = new DropShipService(deps.sql, access, stock, orders, deps.purchaseOrders ?? null);
  const backorders = new BackordersService(deps.sql, access, stock);
  const outbound = new OutboundService(deps.sql, access, stock, fulfillment);
  const portalAccounts = new CustomerPortalService(deps.sql, access, new Argon2PasswordHasher(deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);
  const portalToken = (req: { headers: { authorization?: string } }) => {
    const header = req.headers.authorization ?? '';
    return header.startsWith('Bearer ') ? header.slice(7) : '';
  };

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('sls').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/dashboard', gate(S.dashboard, R), async (req, res) => res.json(await billing.dashboard(actor(req), ws(req))));

  // ---- lookups
  r.get('/lookups/customers', gate(S.orders, R), async (req, res) => res.json(await orders.customers(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/customers/:id/contacts', gate(S.orders, R), async (req, res) => res.json(await orders.contacts(actor(req), ws(req), id(req))));
  r.get('/lookups/items', gate(S.orders, R), async (req, res) => res.json(await orders.items(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/warehouses', gate(S.dashboard, R), async (req, res) => res.json(await orders.warehouses(actor(req), ws(req))));
  r.get('/lookups/vendors', gate(S.orders, R), async (req, res) => res.json(await dropShip.vendors(actor(req), ws(req), parse(vendorLookupQuery, req.query))));
  r.get('/lookups/quotes', gate(S.orders, R), async (req, res) => res.json(await orders.quotes(actor(req), ws(req), parse(lookupQuery, req.query))));

  // ---- sales orders
  r.get('/orders', gate(S.orders, R), async (req, res) => res.json(await orders.orders(actor(req), ws(req), parse(orderListQuery, req.query))));
  r.post('/orders', gate(S.orders, W), async (req, res) => res.status(201).json(await orders.createOrder(actor(req), ws(req), parse(orderBody, req.body))));
  r.post('/orders/from-quote', gate(S.orders, W), async (req, res) =>
    res.status(201).json(await orders.fromQuote(actor(req), ws(req), parse(fromQuoteBody, req.body))));
  r.get('/orders/:id', gate(S.orders, R), async (req, res) => res.json(await orders.order(actor(req), ws(req), id(req))));
  r.patch('/orders/:id', gate(S.orders, W), async (req, res) => res.json(await orders.updateOrder(actor(req), ws(req), id(req), parse(orderPatch, req.body))));
  r.delete('/orders/:id', gate(S.orders, D), async (req, res) => res.json(await orders.deleteOrder(actor(req), ws(req), id(req))));
  r.post('/orders/:id/confirm', gate(S.orders, U), async (req, res) =>
    res.json(await orders.confirm(actor(req), ws(req), id(req), parse(confirmBody, req.body ?? {}))));
  r.post('/orders/:id/reserve', gate(S.orders, W), async (req, res) => res.json(await orders.reserve(actor(req), ws(req), id(req))));
  r.post('/orders/:id/cancel', gate(S.orders, U), async (req, res) =>
    res.json(await orders.cancel(actor(req), ws(req), id(req), parse(cancelOrderBody, req.body ?? {}))));
  r.post('/orders/:id/close', gate(S.orders, U), async (req, res) => res.json(await orders.close(actor(req), ws(req), id(req))));
  r.put('/orders/:id/lines/:lineId/fulfillment', gate(S.orders, W), async (req, res) =>
    res.json(await dropShip.setFulfillment(actor(req), ws(req), id(req), id(req, 'lineId'), parse(fulfillmentBody, req.body))));
  r.post('/orders/:id/drop-ship', gate(S.orders, W), async (req, res) =>
    res.status(201).json(await dropShip.createPurchaseOrders(actor(req), ws(req), id(req), parse(dropShipOrderBody, req.body ?? {}))));
  r.post('/orders/:id/drop-ship/shipments', gate(S.deliveries, W), async (req, res) =>
    res.status(201).json(await dropShip.recordShipment(actor(req), ws(req), id(req), parse(dropShipmentBody, req.body))));

  // ---- backorders
  r.get('/backorders', gate(S.orders, R), async (req, res) => res.json(await backorders.backorders(actor(req), ws(req), parse(backorderQuery, req.query))));
  r.post('/backorders/allocate', gate(S.orders, U), async (req, res) =>
    res.json(await backorders.allocate(actor(req), ws(req), parse(allocateBody, req.body ?? {}))));

  // ---- deliveries
  r.get('/deliveries', gate(S.deliveries, R), async (req, res) => res.json(await fulfillment.deliveries(actor(req), ws(req), parse(deliveryListQuery, req.query))));
  r.post('/deliveries', gate(S.deliveries, W), async (req, res) =>
    res.status(201).json(await fulfillment.createDelivery(actor(req), ws(req), parse(deliveryBody, req.body))));
  r.get('/deliveries/:id', gate(S.deliveries, R), async (req, res) => res.json(await fulfillment.delivery(actor(req), ws(req), id(req))));
  r.patch('/deliveries/:id', gate(S.deliveries, W), async (req, res) =>
    res.json(await fulfillment.updateDelivery(actor(req), ws(req), id(req), parse(deliveryPatch, req.body))));
  r.post('/deliveries/:id/ship', gate(S.deliveries, W), async (req, res) => res.json(await fulfillment.ship(actor(req), ws(req), id(req))));
  r.post('/deliveries/:id/cancel', gate(S.deliveries, U), async (req, res) => res.json(await fulfillment.cancel(actor(req), ws(req), id(req))));
  r.post('/deliveries/:id/pack', gate(S.deliveries, W), async (req, res) => res.json(await outbound.pack(actor(req), ws(req), id(req), parse(packBody, req.body))));
  r.post('/deliveries/:id/unpack', gate(S.deliveries, W), async (req, res) => res.json(await outbound.unpack(actor(req), ws(req), id(req))));

  // ---- warehouse outbound: wave → pick → pack → ship
  r.get('/waves', gate(S.deliveries, R), async (req, res) => res.json(await outbound.waves(actor(req), ws(req), parse(waveListQuery, req.query))));
  r.get('/waves/candidates', gate(S.deliveries, R), async (req, res) => res.json(await outbound.candidates(actor(req), ws(req), parse(waveCandidatesQuery, req.query))));
  r.post('/waves', gate(S.deliveries, W), async (req, res) => res.status(201).json(await outbound.createWave(actor(req), ws(req), parse(waveBody, req.body))));
  r.get('/waves/:id', gate(S.deliveries, R), async (req, res) => res.json(await outbound.wave(actor(req), ws(req), id(req))));
  r.post('/waves/:id/picks', gate(S.deliveries, W), async (req, res) => res.json(await outbound.confirmPicks(actor(req), ws(req), id(req), parse(pickBody, req.body))));
  r.post('/waves/:id/zones', gate(S.deliveries, W), async (req, res) => res.json(await outbound.claimZone(actor(req), ws(req), id(req), parse(zoneClaimBody, req.body))));
  r.post('/waves/:id/cancel', gate(S.deliveries, U), async (req, res) =>
    res.json(await outbound.cancelWave(actor(req), ws(req), id(req), parse(waveCancelBody, req.body).reason)));

  // ---- invoices
  r.get('/invoices', gate(S.invoices, R), async (req, res) => res.json(await billing.invoices(actor(req), ws(req), parse(invoiceListQuery, req.query))));
  r.post('/invoices', gate(S.invoices, W), async (req, res) => res.status(201).json(await billing.createInvoice(actor(req), ws(req), parse(invoiceBody, req.body))));
  r.get('/invoices/:id', gate(S.invoices, R), async (req, res) => res.json(await billing.invoice(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/issue', gate(S.invoices, W), async (req, res) => res.json(await billing.issue(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/einvoice', gate(S.invoices, W), async (req, res) => res.json(await billing.einvoice(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/void', gate(S.invoices, U), async (req, res) => res.json(await billing.voidInvoice(actor(req), ws(req), id(req))));

  // ---- payments received
  r.get('/payments', gate(S.payments, R), async (req, res) => res.json(await billing.payments(actor(req), ws(req), parse(paymentListQuery, req.query))));
  r.post('/payments', gate(S.payments, W), async (req, res) => res.status(201).json(await billing.recordPayment(actor(req), ws(req), parse(paymentBody, req.body))));
  r.post('/payments/:id/reverse', gate(S.payments, U), async (req, res) => res.json(await billing.reversePayment(actor(req), ws(req), id(req))));

  const mounts: { path: string; router: Router }[] = [{ path: '/api/v1/workspaces/:workspaceId/sales', router: r }];
  if (deps.payments) {
    const pay = new PaymentLinksService(deps.sql, access, deps.payments.config, deps.logger, deps.payments.secretKey);
    r.get('/payment-gateways', gate(S.payments, U), async (req, res) => res.json(await pay.gateways(actor(req), ws(req))));
    r.put('/payment-gateways', gate(S.payments, U), async (req, res) => res.json(await pay.saveGateway(actor(req), ws(req), parse(gatewayBody, req.body))));
    r.delete('/payment-gateways/:provider', gate(S.payments, U), async (req, res) =>
      res.json(await pay.removeGateway(actor(req), ws(req), parse(gatewayParam, { provider: req.params.provider }).provider)));
    r.get('/invoices/:id/pay-links', gate(S.invoices, R), async (req, res) => res.json(await pay.linksForInvoice(actor(req), ws(req), id(req))));
    r.post('/invoices/:id/pay-links', gate(S.payments, W), async (req, res) =>
      res.status(201).json(await pay.linkForInvoice(actor(req), ws(req), parse(linkBody, { invoiceId: id(req) }).invoiceId)));
    r.post('/pay-links/:id/cancel', gate(S.payments, W), async (req, res) => res.json(await pay.cancelLink(actor(req), ws(req), id(req))));
    r.post('/quotes/:id/pay-link', gate(S.payments, W), async (req, res) => res.status(201).json(await pay.linkForQuote(actor(req), ws(req), id(req))));

    const redisUrl = deps.payments.redisUrl;
    const limiter = redisUrl && process.env.RATE_LIMIT_BACKEND !== 'memory'
      ? new ObservedRateLimiter(new RedisRateLimiter(redisUrl, new MemoryRateLimiter(), deps.logger), 'redis')
      : new ObservedRateLimiter(new MemoryRateLimiter(), 'memory');
    const view = rateLimit(limiter, { policy: { name: 'pay-view', limit: 120, windowMs: 600_000 } satisfies RatePolicy, key: rateKeys.ip });
    const act = rateLimit(limiter, { policy: { name: 'pay-act', limit: 20, windowMs: 600_000 } satisfies RatePolicy, key: rateKeys.ip });
    const pub = Router();
    pub.get('/links/:token', view, async (req, res) => res.json(await pay.publicView(parse(tokenParam, req.params.token))));
    pub.post('/links/:token/checkout', view, act, async (req, res) =>
      res.json(await pay.publicCheckout(parse(tokenParam, req.params.token), parse(checkoutBody, req.body).provider)));
    pub.post('/links/:token/attempts/:attemptId/confirm', view, act, async (req, res) =>
      res.json(await pay.publicConfirm(parse(tokenParam, req.params.token), parse(tokenParam, req.params.attemptId), parse(payConfirmBody, req.body ?? {}))));
    pub.get('/quotes/:token', view, async (req, res) => res.json(await pay.quotePayment(parse(tokenParam, req.params.token))));
    pub.post('/quotes/:token', view, act, async (req, res) => res.json(await pay.startQuotePayment(parse(tokenParam, req.params.token))));
    pub.post('/webhooks/:provider/:token', async (req, res) => {
      const p = parse(gatewayParam, { provider: req.params.provider }).provider;
      const raw = (req as typeof req & { rawBody?: Buffer }).rawBody;
      res.json(await pay.webhook(p, parse(tokenParam, req.params.token), raw, req.headers));
    });
    mounts.push({ path: '/api/v1/public/payments', router: pub });
  }

  // ---- customers: credit and terms
  r.get('/customers', gate(S.customers, R), async (req, res) => res.json(await customers.customers(actor(req), ws(req), parse(customerListQuery, req.query))));
  r.get('/customers/:id', gate(S.customers, R), async (req, res) => res.json(await customers.customer(actor(req), ws(req), id(req))));
  r.put('/customers/:id/terms', gate(S.customers, U), async (req, res) =>
    res.json(await customers.updateTerms(actor(req), ws(req), id(req), parse(termsBody, req.body))));
  r.get('/customers/:id/credit-check', gate(S.orders, R), async (req, res) =>
    res.json(await customers.check(actor(req), ws(req), id(req), Math.max(Number(req.query.amount ?? 0) || 0, 0))));

  // ---- price lists
  r.get('/price-lists', gate(S.pricing, R), async (req, res) => res.json(await pricing.lists(actor(req), ws(req))));
  r.post('/price-lists', gate(S.pricing, U), async (req, res) => res.status(201).json(await pricing.create(actor(req), ws(req), parse(priceListBody, req.body))));
  r.get('/price-lists/:id', gate(S.pricing, R), async (req, res) => res.json(await pricing.list(actor(req), ws(req), id(req))));
  r.patch('/price-lists/:id', gate(S.pricing, U), async (req, res) =>
    res.json(await pricing.update(actor(req), ws(req), id(req), parse(priceListPatch, req.body))));
  r.put('/price-lists/:id/items', gate(S.pricing, U), async (req, res) =>
    res.json(await pricing.setItems(actor(req), ws(req), id(req), parse(priceListItemsBody, req.body))));
  r.delete('/price-lists/:id', gate(S.pricing, D), async (req, res) => res.json(await pricing.remove(actor(req), ws(req), id(req))));

  // ---- returns
  r.get('/returns', gate(S.returns, R), async (req, res) => res.json(await returns.returns(actor(req), ws(req), parse(returnListQuery, req.query))));
  r.get('/returns/returnable/:id', gate(S.returns, R), async (req, res) => res.json(await returns.returnable(actor(req), ws(req), id(req))));
  r.post('/returns', gate(S.returns, W), async (req, res) => res.status(201).json(await returns.create(actor(req), ws(req), parse(returnBody, req.body))));
  r.get('/returns/:id', gate(S.returns, R), async (req, res) => res.json(await returns.returnOf(actor(req), ws(req), id(req))));
  r.post('/returns/:id/receive', gate(S.returns, W), async (req, res) => res.json(await returns.receive(actor(req), ws(req), id(req))));
  r.post('/returns/:id/credit', gate(S.returns, U), async (req, res) =>
    res.json(await returns.credit(actor(req), ws(req), id(req), parse(creditReturnBody, req.body ?? {}))));
  r.post('/returns/:id/cancel', gate(S.returns, U), async (req, res) => res.json(await returns.cancel(actor(req), ws(req), id(req))));

  // ---- credit notes
  r.get('/credit-notes', gate(S.creditNotes, R), async (req, res) =>
    res.json(await creditNotes.notes(actor(req), ws(req), parse(creditNoteListQuery, req.query))));
  r.post('/credit-notes', gate(S.creditNotes, W), async (req, res) =>
    res.status(201).json(await creditNotes.create(actor(req), ws(req), parse(creditNoteBody, req.body))));
  r.get('/credit-notes/:id', gate(S.creditNotes, R), async (req, res) => res.json(await creditNotes.note(actor(req), ws(req), id(req))));
  r.post('/credit-notes/:id/apply', gate(S.creditNotes, U), async (req, res) =>
    res.json(await creditNotes.apply(actor(req), ws(req), id(req), parse(applyCreditBody, req.body))));
  r.post('/credit-notes/:id/void', gate(S.creditNotes, D), async (req, res) => res.json(await creditNotes.voidNote(actor(req), ws(req), id(req))));

  // ---- subscriptions
  const SUB = S.subscriptions;
  r.get('/subscriptions', gate(SUB, R), async (req, res) => res.json(await subscriptions.list(actor(req), ws(req), parse(subscriptionListQuery, req.query))));
  r.get('/subscriptions/metrics', gate(SUB, R), async (req, res) => res.json(await subscriptions.metrics(actor(req), ws(req))));
  r.get('/subscriptions/lookups/customers', gate(SUB, R), async (req, res) =>
    res.json(await subscriptions.customers(actor(req), ws(req), parse(subLookupQuery, req.query))));
  r.get('/subscriptions/lookups/items', gate(SUB, R), async (req, res) => res.json(await subscriptions.items(actor(req), ws(req), parse(subLookupQuery, req.query))));
  r.get('/subscriptions/lookups/quotes', gate(SUB, R), async (req, res) => res.json(await subscriptions.quotes(actor(req), ws(req))));
  r.get('/subscriptions/billing/preview', gate(SUB, R), async (req, res) =>
    res.json(await subscriptions.billingPreview(actor(req), ws(req), parse(billingPreviewQuery, req.query))));
  r.post('/subscriptions/billing/run', gate(SUB, U), async (req, res) =>
    res.json(await subscriptions.runBilling(actor(req), ws(req), parse(billingRunBody, req.body ?? {}))));
  r.post('/subscriptions', gate(SUB, W), async (req, res) => res.status(201).json(await subscriptions.create(actor(req), ws(req), parse(subscriptionBody, req.body))));
  r.post('/subscriptions/from-quote', gate(SUB, W), async (req, res) =>
    res.status(201).json(await subscriptions.fromQuote(actor(req), ws(req), parse(subFromQuoteBody, req.body))));
  r.get('/subscriptions/:id', gate(SUB, R), async (req, res) => res.json(await subscriptions.subscription(actor(req), ws(req), id(req))));
  r.patch('/subscriptions/:id', gate(SUB, W), async (req, res) =>
    res.json(await subscriptions.update(actor(req), ws(req), id(req), parse(subscriptionPatch, req.body))));
  r.post('/subscriptions/:id/lines/preview', gate(SUB, R), async (req, res) =>
    res.json(await subscriptions.amendPreview(actor(req), ws(req), id(req), parse(subscriptionLinesBody, req.body))));
  r.put('/subscriptions/:id/lines', gate(SUB, W), async (req, res) =>
    res.json(await subscriptions.amend(actor(req), ws(req), id(req), parse(subscriptionLinesBody, req.body))));
  r.delete('/subscriptions/:id', gate(SUB, W), async (req, res) => res.json(await subscriptions.remove(actor(req), ws(req), id(req))));
  r.post('/subscriptions/:id/activate', gate(SUB, W), async (req, res) => res.json(await subscriptions.activate(actor(req), ws(req), id(req))));
  r.post('/subscriptions/:id/pause', gate(SUB, U), async (req, res) => res.json(await subscriptions.pause(actor(req), ws(req), id(req))));
  r.post('/subscriptions/:id/resume', gate(SUB, U), async (req, res) =>
    res.json(await subscriptions.resume(actor(req), ws(req), id(req), parse(resumeSubBody, req.body ?? {}))));
  r.post('/subscriptions/:id/cancel', gate(SUB, U), async (req, res) =>
    res.json(await subscriptions.cancel(actor(req), ws(req), id(req), parse(cancelSubBody, req.body))));
  r.post('/subscriptions/:id/keep', gate(SUB, U), async (req, res) => res.json(await subscriptions.keep(actor(req), ws(req), id(req))));
  r.post('/subscriptions/:id/renew', gate(SUB, U), async (req, res) =>
    res.json(await subscriptions.renew(actor(req), ws(req), id(req), parse(renewSubBody, req.body ?? {}))));

  // ---- commissions
  const COM = S.commissions;
  r.get('/commissions/plans', gate(COM, R), async (req, res) => res.json(await commissions.plans(actor(req), ws(req))));
  r.get('/commissions/people', gate(COM, U), async (req, res) => res.json(await commissions.people(actor(req), ws(req))));
  r.post('/commissions/plans', gate(COM, U), async (req, res) => res.status(201).json(await commissions.createPlan(actor(req), ws(req), parse(planBody, req.body))));
  r.patch('/commissions/plans/:id', gate(COM, U), async (req, res) =>
    res.json(await commissions.updatePlan(actor(req), ws(req), id(req), parse(planPatch, req.body))));
  r.put('/commissions/plans/:id/members', gate(COM, U), async (req, res) =>
    res.json(await commissions.setPlanMembers(actor(req), ws(req), id(req), parse(planMembersBody, req.body))));
  r.delete('/commissions/plans/:id', gate(COM, U), async (req, res) => res.json(await commissions.deletePlan(actor(req), ws(req), id(req))));
  r.get('/commissions/statements', gate(COM, R), async (req, res) => res.json(await commissions.statements(actor(req), ws(req), parse(statementsQuery, req.query))));
  r.get('/commissions/statement', gate(COM, R), async (req, res) => res.json(await commissions.statement(actor(req), ws(req), parse(statementQuery, req.query))));
  r.post('/commissions/statements', gate(COM, U), async (req, res) => res.status(201).json(await commissions.approve(actor(req), ws(req), parse(approveBody, req.body))));
  r.post('/commissions/statements/:id/pay', gate(COM, U), async (req, res) =>
    res.json(await commissions.pay(actor(req), ws(req), id(req), parse(payBody, req.body ?? {}))));
  r.delete('/commissions/statements/:id', gate(COM, U), async (req, res) => res.json(await commissions.reopen(actor(req), ws(req), id(req))));

  if (deps.orm) {
    const orm = new OrmUnitOfWork(deps.orm, deps.logger);
    const desk = new SalesDeskService(orm, access, orders);
    const commercial = new SalesCommercialService(orm, access, orders);
    r.get('/desk/settings', gate(S.dashboard, R), async (req, res) => res.json(await desk.settings(actor(req), ws(req))));
    r.put('/desk/settings', gate(S.dashboard, U), async (req, res) => res.json(await desk.saveSettings(actor(req), ws(req), parse(settingsBody, req.body))));
    r.get('/command', gate(S.command, R), async (req, res) => res.json(await desk.command(actor(req), ws(req))));
    r.get('/analytics', gate(S.analytics, R), async (req, res) => res.json(await desk.analytics(actor(req), ws(req))));
    r.get('/contracts', gate(S.contracts, R), async (req, res) => res.json(await desk.contracts(actor(req), ws(req))));
    r.post('/contracts', gate(S.contracts, W), async (req, res) => res.status(201).json(await desk.createContract(actor(req), ws(req), parse(contractBody, req.body))));
    r.get('/contracts/:id', gate(S.contracts, R), async (req, res) => res.json(await desk.contract(actor(req), ws(req), id(req))));
    r.post('/contracts/:id/activate', gate(S.contracts, U), async (req, res) => res.json(await desk.activateContract(actor(req), ws(req), id(req))));
    r.post('/contracts/:id/release', gate(S.orders, W), async (req, res) =>
      res.status(201).json(await desk.releaseContract(actor(req), ws(req), id(req), parse(releaseBody, req.body))));
    r.get('/promotions', gate(S.promotions, R), async (req, res) => res.json(await desk.promotions(actor(req), ws(req))));
    r.post('/promotions', gate(S.promotions, U), async (req, res) => res.status(201).json(await desk.createPromotion(actor(req), ws(req), parse(promotionBody, req.body))));
    r.post('/orders/:id/promotion', gate(S.orders, W), async (req, res) =>
      res.json(await desk.applyPromotion(actor(req), ws(req), id(req), parse(promoApplyBody, req.body).code)));
    r.get('/collections', gate(S.collections, R), async (req, res) => res.json(await desk.collections(actor(req), ws(req))));
    r.post('/collections', gate(S.collections, W), async (req, res) => res.status(201).json(await desk.openCollection(actor(req), ws(req), parse(collectionBody, req.body))));
    r.patch('/collections/:id', gate(S.collections, U), async (req, res) =>
      res.json(await desk.updateCollection(actor(req), ws(req), id(req), parse(collectionPatch, req.body))));
    r.get('/approvals', gate(S.approvals, R), async (req, res) => res.json(await desk.approvals(actor(req), ws(req))));
    r.post('/orders/:id/hold', gate(S.approvals, U), async (req, res) =>
      res.json(await desk.holdOrder(actor(req), ws(req), id(req), parse(holdBody, req.body).reason)));
    r.post('/orders/:id/release-hold', gate(S.approvals, U), async (req, res) => res.json(await desk.releaseHold(actor(req), ws(req), id(req))));
    r.post('/orders/:id/decision', gate(S.approvals, U), async (req, res) =>
      res.json(await desk.decideOrder(actor(req), ws(req), id(req), parse(decisionBody, req.body))));
    r.get('/shipping', gate(S.shipping, R), async (req, res) => res.json(await desk.shippingMethods(actor(req), ws(req))));
    r.post('/shipping', gate(S.shipping, U), async (req, res) => res.status(201).json(await desk.createShippingMethod(actor(req), ws(req), parse(shippingBody, req.body))));
    r.put('/orders/:id/shipping', gate(S.orders, W), async (req, res) =>
      res.json(await desk.setOrderShipping(actor(req), ws(req), id(req), parse(shipOrderBody, req.body))));
    r.post('/deliveries/:id/proof', gate(S.deliveries, W), async (req, res) =>
      res.json(await desk.recordProof(actor(req), ws(req), id(req), parse(proofBody, req.body).proofName)));
    r.get('/promise', gate(S.promise, R), async (req, res) => res.json(await desk.promise(actor(req), ws(req), parse(promiseQuery, req.query))));
    r.post('/orders/:id/promise', gate(S.orders, W), async (req, res) => res.json(await desk.promiseOrder(actor(req), ws(req), id(req))));
    r.get('/territories', gate(S.territories, R), async (req, res) => res.json(await desk.territories(actor(req), ws(req))));
    r.post('/territories', gate(S.territories, U), async (req, res) => res.status(201).json(await desk.saveTerritory(actor(req), ws(req), parse(territoryBody, req.body))));
    r.put('/territories/:id', gate(S.territories, U), async (req, res) =>
      res.json(await desk.saveTerritory(actor(req), ws(req), parse(territoryBody, req.body), id(req))));
    r.get('/schedules', gate(S.schedules, R), async (req, res) => res.json(await desk.schedules(actor(req), ws(req))));
    r.post('/schedules', gate(S.schedules, W), async (req, res) => res.status(201).json(await desk.createSchedule(actor(req), ws(req), parse(scheduleBody, req.body))));
    r.post('/schedules/:id/ready', gate(S.schedules, U), async (req, res) => res.json(await desk.markScheduleReady(actor(req), ws(req), id(req))));
    r.post('/schedules/:id/invoice', gate(S.invoices, W), async (req, res) => res.status(201).json(await desk.invoiceSchedule(actor(req), ws(req), id(req))));
    r.get('/standing-orders', gate(S.standing, R), async (req, res) => res.json(await desk.standingOrders(actor(req), ws(req))));
    r.post('/standing-orders', gate(S.standing, W), async (req, res) => res.status(201).json(await desk.createStanding(actor(req), ws(req), parse(standingBody, req.body))));
    r.post('/standing-orders/:id/run', gate(S.orders, W), async (req, res) => res.status(201).json(await desk.runStanding(actor(req), ws(req), id(req))));
    r.get('/portal-links', gate(S.portal, R), async (req, res) => res.json(await desk.portalLinks(actor(req), ws(req))));
    r.post('/portal-links', gate(S.portal, W), async (req, res) => res.status(201).json(await desk.createPortalLink(actor(req), ws(req), parse(portalBody, req.body))));
    r.get('/portal-users', gate(S.portal, R), async (req, res) => res.json(await portalAccounts.users(actor(req), ws(req))));
    r.post('/portal-users', gate(S.portal, W), async (req, res) => res.status(201).json(await portalAccounts.invite(actor(req), ws(req), parse(portalUserBody, req.body))));
    r.post('/portal-users/:id/disable', gate(S.portal, U), async (req, res) => res.json(await portalAccounts.disable(actor(req), ws(req), id(req))));
    r.get('/reorders', gate(S.portal, R), async (req, res) => res.json(await commercial.reorders(actor(req), ws(req))));
    r.post('/reorders/:id/decision', gate(S.orders, W), async (req, res) =>
      res.json(await commercial.decideReorder(actor(req), ws(req), id(req), parse(reorderDecision, req.body).accept)));
    r.get('/ship-tos', gate(S.shipTos, R), async (req, res) => res.json(await commercial.shipTos(actor(req), ws(req), typeof req.query.companyId === 'string' ? req.query.companyId : undefined)));
    r.post('/ship-tos', gate(S.shipTos, W), async (req, res) => res.status(201).json(await commercial.createShipTo(actor(req), ws(req), parse(shipToBody, req.body))));
    r.put('/orders/:id/ship-to', gate(S.orders, W), async (req, res) =>
      res.json(await commercial.setOrderShipTo(actor(req), ws(req), id(req), parse(orderShipToBody, req.body).shipToId)));
    r.get('/customer-items', gate(S.customerItems, R), async (req, res) => res.json(await commercial.customerItems(actor(req), ws(req))));
    r.post('/customer-items', gate(S.customerItems, W), async (req, res) => res.status(201).json(await commercial.saveCustomerItem(actor(req), ws(req), parse(customerItemBody, req.body))));
    r.get('/kits', gate(S.kits, R), async (req, res) => res.json(await commercial.kits(actor(req), ws(req))));
    r.post('/kits', gate(S.kits, W), async (req, res) => res.status(201).json(await commercial.createKit(actor(req), ws(req), parse(kitBody, req.body))));
    r.post('/orders/:id/kit', gate(S.orders, W), async (req, res) =>
      res.json(await commercial.explodeKit(actor(req), ws(req), id(req), parse(explodeBody, req.body))));
    r.get('/surcharges', gate(S.surcharges, R), async (req, res) => res.json(await commercial.surcharges(actor(req), ws(req))));
    r.post('/surcharges', gate(S.surcharges, U), async (req, res) => res.status(201).json(await commercial.createSurcharge(actor(req), ws(req), parse(surchargeBody, req.body))));
    r.put('/orders/:id/surcharge', gate(S.orders, W), async (req, res) =>
      res.json(await commercial.setOrderSurcharge(actor(req), ws(req), id(req), parse(orderSurchargeBody, req.body).surchargeId)));
    r.put('/orders/:id/incoterm', gate(S.orders, W), async (req, res) =>
      res.json(await commercial.setOrderIncoterm(actor(req), ws(req), id(req), parse(orderIncotermBody, req.body).incoterm)));
    r.get('/rebates', gate(S.rebates, R), async (req, res) => res.json(await commercial.rebates(actor(req), ws(req))));
    r.post('/rebates', gate(S.rebates, W), async (req, res) => res.status(201).json(await commercial.createRebate(actor(req), ws(req), parse(rebateBody, req.body))));
    r.post('/rebates/accrue', gate(S.rebates, U), async (req, res) => res.json(await commercial.accrueRebates(actor(req), ws(req), parse(accrueBody, req.body))));
    r.post('/rebates/accruals/:id/settle', gate(S.rebates, U), async (req, res) => res.json(await commercial.settleRebate(actor(req), ws(req), id(req))));
    r.get('/statements', gate(S.statements, R), async (req, res) => res.json(await commercial.statement(actor(req), ws(req), parse(commercialStatementQuery, req.query).companyId)));
    r.put('/early-pay', gate(S.customers, U), async (req, res) => res.json(await commercial.saveEarlyPay(actor(req), ws(req), parse(earlyPayBody, req.body))));
    r.get('/leakage', gate(S.leakage, R), async (req, res) => res.json(await commercial.leakage(actor(req), ws(req))));

    const pub = Router();
    pub.get('/orders/:token', async (req, res) => res.json(await desk.publicPortal(String(req.params.token ?? ''))));
    pub.post('/orders/:token/reorder', async (req, res) =>
      res.status(201).json(await commercial.publicReorder(String(req.params.token ?? ''), parse(reorderBody, req.body))));
    mounts.push({ path: '/api/v1/public/sales', router: pub });

    const account = Router();
    const portalWorkspace = (req: { params: { workspaceId?: string } }) => parseUuidParam(req.params.workspaceId, 'workspaceId');
    account.get('/:workspaceId/invite/:token', async (req, res) =>
      res.json(await portalAccounts.invitePreview(portalWorkspace(req), String(req.params.token ?? ''))));
    account.post('/:workspaceId/invite/:token', async (req, res) =>
      res.json(await portalAccounts.acceptInvite(portalWorkspace(req), String(req.params.token ?? ''), parse(portalAcceptBody, req.body))));
    account.post('/:workspaceId/login', async (req, res) =>
      res.json(await portalAccounts.login(portalWorkspace(req), parse(portalLoginBody, req.body))));
    account.post('/logout', async (req, res) => res.json(await portalAccounts.logout(portalToken(req))));
    account.get('/home', async (req, res) => res.json(await portalAccounts.home(portalToken(req))));
    account.get('/statement', async (req, res) => res.json(await portalAccounts.statement(portalToken(req))));
    account.get('/invoices/:id', async (req, res) => res.json(await portalAccounts.invoice(portalToken(req), id(req))));
    account.post('/invoices/:id/pay', async (req, res) => res.json(await portalAccounts.payInvoice(portalToken(req), id(req))));
    account.get('/cases', async (req, res) => res.json(await portalAccounts.cases(portalToken(req))));
    account.post('/cases', async (req, res) => res.status(201).json(await portalAccounts.createCase(portalToken(req), parse(portalCaseBody, req.body))));
    account.get('/cases/:id', async (req, res) => res.json(await portalAccounts.caseDetail(portalToken(req), id(req))));
    account.post('/cases/:id/reply', async (req, res) =>
      res.json(await portalAccounts.replyCase(portalToken(req), id(req), parse(portalReplyBody, req.body))));
    mounts.push({ path: '/api/v1/public/customer-portal', router: account });
  }

  return { mounts };
}
