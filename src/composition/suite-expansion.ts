import { Router } from 'express';

import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { ModuleAccess } from '../platform/module-access.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { RatePolicy } from '../platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import {
  catalogQuery,
  checkoutBody,
  closeSessionBody,
  openSessionBody,
  orderListQuery as posOrderQuery,
  PosService,
  POS_SLUGS,
  registerBody,
  sessionListQuery,
  voidBody,
} from '../pos/service.js';
import {
  PartnerPortalService,
  inviteBody,
  settingsBody as partnerSettingsBody,
  tokenParam as partnerTokenParam,
} from '../partners/service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import {
  listingBody,
  catalogListQuery,
  loyaltyListQuery,
  orderListQuery as shopOrderQuery,
  orderStatusBody,
  publicCheckoutBody,
  publicTrackQuery,
  settingsBody as shopSettingsBody,
  StorefrontService,
  SHP_SLUGS,
  workspaceIdParam,
} from '../storefront/service.js';
import { StockLedger } from '../supply/ledger.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type SuiteExpansionDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly redisUrl?: string | null;
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const MINUTE = 60_000;
const POLICIES = {
  view: { name: 'suite-public-view', limit: 120, windowMs: 10 * MINUTE },
  write: { name: 'suite-public-write', limit: 12, windowMs: 10 * MINUTE },
} satisfies Record<string, RatePolicy>;

function access(deps: SuiteExpansionDeps, slugs: readonly string[], code: string) {
  return new ModuleAccess(new PeopleAccess(deps.permissions), deps.permissions, slugs, code);
}

function staffRouter(deps: SuiteExpansionDeps, product: string) {
  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require(product as never).handler);
  return r;
}

export function createSuiteExpansionModule(deps: SuiteExpansionDeps) {
  const { gate, actor, ws, id } = routeKit(deps.permit);
  const limiter =
    deps.redisUrl && process.env.RATE_LIMIT_BACKEND !== 'memory'
      ? new ObservedRateLimiter(new RedisRateLimiter(deps.redisUrl, new MemoryRateLimiter(), deps.logger), 'redis')
      : new ObservedRateLimiter(new MemoryRateLimiter(), 'memory');
  const view = rateLimit(limiter, { policy: POLICIES.view, key: rateKeys.ip });
  const write = rateLimit(limiter, { policy: POLICIES.write, key: rateKeys.ip });

  const ledger = new StockLedger();
  const pos = new PosService(deps.sql, access(deps, Object.values(POS_SLUGS), 'POS_FORBIDDEN'), ledger);
  const posR = staffRouter(deps, 'pos');
  posR.get('/dashboard', gate(POS_SLUGS.dashboard, R), async (req, res) => res.json(await pos.dashboard(actor(req), ws(req))));
  posR.get('/registers', gate(POS_SLUGS.register, R), async (req, res) => res.json(await pos.registers(actor(req), ws(req))));
  posR.post('/registers', gate(POS_SLUGS.register, W), async (req, res) => res.status(201).json(await pos.createRegister(actor(req), ws(req), parse(registerBody, req.body))));
  posR.get('/sessions', gate(POS_SLUGS.sessions, R), async (req, res) => res.json(await pos.sessions(actor(req), ws(req), parse(sessionListQuery, req.query))));
  posR.post('/sessions', gate(POS_SLUGS.sessions, W), async (req, res) => res.status(201).json(await pos.openSession(actor(req), ws(req), parse(openSessionBody, req.body))));
  posR.post('/sessions/:id/close', gate(POS_SLUGS.sessions, W), async (req, res) => res.json(await pos.closeSession(actor(req), ws(req), id(req), parse(closeSessionBody, req.body))));
  posR.get('/catalog', gate(POS_SLUGS.orders, R), async (req, res) => res.json(await pos.catalog(actor(req), ws(req), parse(catalogQuery, req.query))));
  posR.get('/orders', gate(POS_SLUGS.orders, R), async (req, res) => res.json(await pos.orders(actor(req), ws(req), parse(posOrderQuery, req.query))));
  posR.post('/orders', gate(POS_SLUGS.orders, W), async (req, res) => res.status(201).json(await pos.checkout(actor(req), ws(req), parse(checkoutBody, req.body))));
  posR.get('/orders/:id', gate(POS_SLUGS.orders, R), async (req, res) => res.json(await pos.order(actor(req), ws(req), id(req))));
  posR.post('/orders/:id/void', gate(POS_SLUGS.orders, W), async (req, res) => res.json(await pos.voidOrder(actor(req), ws(req), id(req), parse(voidBody, req.body ?? {}))));

  const store = new StorefrontService(deps.sql, access(deps, Object.values(SHP_SLUGS), 'STORE_FORBIDDEN'), ledger);
  const storeR = staffRouter(deps, 'shp');
  storeR.get('/dashboard', gate(SHP_SLUGS.dashboard, R), async (req, res) => res.json(await store.dashboard(actor(req), ws(req))));
  storeR.get('/settings', gate(SHP_SLUGS.settings, R), async (req, res) => res.json(await store.settings(actor(req), ws(req))));
  storeR.put('/settings', gate(SHP_SLUGS.settings, U), async (req, res) => res.json(await store.updateSettings(actor(req), ws(req), parse(shopSettingsBody, req.body))));
  storeR.get('/catalog', gate(SHP_SLUGS.catalog, R), async (req, res) => res.json(await store.catalog(actor(req), ws(req), parse(catalogListQuery, req.query))));
  storeR.post('/catalog', gate(SHP_SLUGS.catalog, W), async (req, res) => res.status(201).json(await store.upsertListing(actor(req), ws(req), parse(listingBody, req.body))));
  storeR.get('/orders', gate(SHP_SLUGS.orders, R), async (req, res) => res.json(await store.orders(actor(req), ws(req), parse(shopOrderQuery, req.query))));
  storeR.get('/orders/:id', gate(SHP_SLUGS.orders, R), async (req, res) => res.json(await store.order(actor(req), ws(req), id(req))));
  storeR.post('/orders/:id/status', gate(SHP_SLUGS.orders, W), async (req, res) => res.json(await store.setOrderStatus(actor(req), ws(req), id(req), parse(orderStatusBody, req.body))));
  storeR.get('/loyalty', gate(SHP_SLUGS.orders, R), async (req, res) => res.json(await store.loyalty(actor(req), ws(req), parse(loyaltyListQuery, req.query))));
  const shopPub = Router();
  shopPub.get('/:workspaceId', view, async (req, res) => res.json(await store.publicHome(parse(workspaceIdParam, req.params.workspaceId))));
  shopPub.get('/:workspaceId/loyalty', view, async (req, res) => {
    const query = parse(publicTrackQuery, req.query);
    res.json(await store.publicLoyalty(parse(workspaceIdParam, req.params.workspaceId), query.email));
  });
  shopPub.get('/:workspaceId/orders/:number', view, async (req, res) => {
    const query = parse(publicTrackQuery, req.query);
    res.json(await store.publicTrack(parse(workspaceIdParam, req.params.workspaceId), String(req.params.number ?? ''), query.email));
  });
  shopPub.post('/:workspaceId/checkout', view, write, async (req, res) =>
    res.status(201).json(await store.publicCheckout(parse(workspaceIdParam, req.params.workspaceId), parse(publicCheckoutBody, req.body))));

  const partners = new PartnerPortalService(deps.sql, access(deps, ['crm.partners.portal'], 'PARTNER_FORBIDDEN'));
  const ptrR = staffRouter(deps, 'crm');
  ptrR.get('/settings', gate('crm.partners.portal', R), async (req, res) => res.json(await partners.settings(actor(req), ws(req))));
  ptrR.put('/settings', gate('crm.partners.portal', U), async (req, res) => res.json(await partners.updateSettings(actor(req), ws(req), parse(partnerSettingsBody, req.body))));
  ptrR.get('/companies', gate('crm.partners.portal', R), async (req, res) => res.json(await partners.companies(actor(req), ws(req))));
  ptrR.post('/invite', gate('crm.partners.portal', W), async (req, res) => res.status(201).json(await partners.invite(actor(req), ws(req), parse(inviteBody, req.body))));
  const ptrPub = Router();
  ptrPub.get('/:workspaceId', view, async (req, res) => res.json(await partners.publicHome(parse(workspaceIdParam, req.params.workspaceId))));
  ptrPub.get('/:workspaceId/:token', view, async (req, res) =>
    res.json(await partners.publicDesk(parse(workspaceIdParam, req.params.workspaceId), parse(partnerTokenParam, req.params.token))));

  return {
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/pos', router: posR },
      { path: '/api/v1/workspaces/:workspaceId/store', router: storeR },
      { path: '/api/v1/workspaces/:workspaceId/partners', router: ptrR },
      { path: '/api/v1/public/shop', router: shopPub },
      { path: '/api/v1/public/partner', router: ptrPub },
    ],
  };
}
