import { Router } from 'express';

import type { DataSource } from 'typeorm';

import { parse } from '../controllers/people/leave-parse.js';
import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import {
  affiliateBody,
  availabilityBody,
  handoffBody,
  pettyCashBody,
  pollBody,
  shippingRuleBody,
  SuitePulseService,
  tipBody,
  wishlistBody,
} from '../services/suite-pulse.service.js';
import { routeKit } from '../supply/routes/kit.js';

function owned(prefixes: readonly string[]) {
  return (req: { path: string }, _res: unknown, next: (arg?: unknown) => void) => {
    if (!prefixes.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  };
}

export function createSuitePulseRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { pulse: SuitePulseService; mounts: readonly { path: string; router: Router }[] } {
  const pulse = new SuitePulseService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/affiliates']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/affiliates', gate('crm.affiliates', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listAffiliates(actor(req), ws(req))));
  crm.post('/affiliates', gate('crm.affiliates', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createAffiliate(actor(req), ws(req), parse(affiliateBody, req.body))));
  crm.post('/affiliates/:affiliateId/activate', gate('crm.affiliates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.activateAffiliate(actor(req), ws(req), id(req, 'affiliateId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/handoffs']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/handoffs', gate('service.handoffs', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listHandoffs(actor(req), ws(req))));
  service.post('/handoffs', gate('service.handoffs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createHandoff(actor(req), ws(req), parse(handoffBody, req.body))));
  service.post('/handoffs/:handoffId/hand', gate('service.handoffs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.handHandoff(actor(req), ws(req), id(req, 'handoffId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/tips']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/tips', gate('pos.tips', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listTips(actor(req), ws(req))));
  pos.post('/tips', gate('pos.tips', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createTip(actor(req), ws(req), parse(tipBody, req.body))));
  pos.post('/tips/:tipId/record', gate('pos.tips', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.recordTip(actor(req), ws(req), id(req, 'tipId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/wishlists', '/shipping-rules']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/wishlists', gate('store.wishlists', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listWishlists(actor(req), ws(req))));
  store.post('/wishlists', gate('store.wishlists', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createWishlist(actor(req), ws(req), parse(wishlistBody, req.body))));
  store.post('/wishlists/:wishlistId/keep', gate('store.wishlists', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.keepWishlist(actor(req), ws(req), id(req, 'wishlistId'))));
  store.get('/shipping-rules', gate('store.shipping-rules', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listShippingRules(actor(req), ws(req))));
  store.post('/shipping-rules', gate('store.shipping-rules', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createShippingRule(actor(req), ws(req), parse(shippingRuleBody, req.body))));
  store.post('/shipping-rules/:ruleId/activate', gate('store.shipping-rules', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.activateShippingRule(actor(req), ws(req), id(req, 'ruleId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/petty-cash']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/petty-cash', gate('finance.petty-cash', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listPettyCash(actor(req), ws(req))));
  finance.post('/petty-cash', gate('finance.petty-cash', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createPettyCash(actor(req), ws(req), parse(pettyCashBody, req.body))));
  finance.post('/petty-cash/:cashId/open', gate('finance.petty-cash', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.openPettyCash(actor(req), ws(req), id(req, 'cashId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/polls']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/polls', gate('work.polls', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listPolls(actor(req), ws(req))));
  work.post('/polls', gate('work.polls', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createPoll(actor(req), ws(req), parse(pollBody, req.body))));
  work.post('/polls/:pollId/open', gate('work.polls', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.openPoll(actor(req), ws(req), id(req, 'pollId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/availability']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/availability', gate('people.availability', AccessLevel.READ), async (req, res) =>
    res.json(await pulse.listAvailability(actor(req), ws(req))));
  people.post('/availability', gate('people.availability', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await pulse.createAvailability(actor(req), ws(req), parse(availabilityBody, req.body))));
  people.post('/availability/:availabilityId/publish', gate('people.availability', AccessLevel.UPDATE), async (req, res) =>
    res.json(await pulse.publishAvailability(actor(req), ws(req), id(req, 'availabilityId'))));

  return {
    pulse,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
    ],
  };
}
