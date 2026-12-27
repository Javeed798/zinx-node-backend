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
  accountPlanBody,
  bidBody,
  competitorBody,
  escalationBody,
  giftCardBody,
  lotBody,
  reviewBody,
  snapshotBody,
  SuiteExtendService,
} from '../services/suite-extend.service.js';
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

export function createSuiteExtendRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { extend: SuiteExtendService; mounts: readonly { path: string; router: Router }[] } {
  const extend = new SuiteExtendService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/competitors', '/account-plans']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/competitors', gate('crm.competitors', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listCompetitors(actor(req), ws(req))));
  crm.post('/competitors', gate('crm.competitors', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createCompetitor(actor(req), ws(req), parse(competitorBody, req.body))));
  crm.post('/competitors/:competitorId/track', gate('crm.competitors', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.trackCompetitor(actor(req), ws(req), id(req, 'competitorId'))));
  crm.get('/account-plans', gate('crm.success.plans', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listAccountPlans(actor(req), ws(req))));
  crm.post('/account-plans', gate('crm.success.plans', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createAccountPlan(actor(req), ws(req), parse(accountPlanBody, req.body))));
  crm.post('/account-plans/:planId/activate', gate('crm.success.plans', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.activateAccountPlan(actor(req), ws(req), id(req, 'planId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/escalations']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/escalations', gate('service.escalations', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listEscalations(actor(req), ws(req))));
  service.post('/escalations', gate('service.escalations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createEscalation(actor(req), ws(req), parse(escalationBody, req.body))));
  service.post('/escalations/:escalationId/activate', gate('service.escalations', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.activateEscalation(actor(req), ws(req), id(req, 'escalationId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/gift-cards']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/gift-cards', gate('pos.gift-cards', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listGiftCards(actor(req), ws(req))));
  pos.post('/gift-cards', gate('pos.gift-cards', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createGiftCard(actor(req), ws(req), parse(giftCardBody, req.body))));
  pos.post('/gift-cards/:cardId/issue', gate('pos.gift-cards', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.issueGiftCard(actor(req), ws(req), id(req, 'cardId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/reviews']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/reviews', gate('store.reviews', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listReviews(actor(req), ws(req))));
  store.post('/reviews', gate('store.reviews', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createReview(actor(req), ws(req), parse(reviewBody, req.body))));
  store.post('/reviews/:reviewId/publish', gate('store.reviews', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.publishReview(actor(req), ws(req), id(req, 'reviewId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/lots']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/lots', gate('supply.lots', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listLots(actor(req), ws(req))));
  supply.post('/lots', gate('supply.lots', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createLot(actor(req), ws(req), parse(lotBody, req.body))));
  supply.post('/lots/:lotId/release', gate('supply.lots', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.releaseLot(actor(req), ws(req), id(req, 'lotId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/bids']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/bids', gate('people.bids', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listBids(actor(req), ws(req))));
  people.post('/bids', gate('people.bids', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createBid(actor(req), ws(req), parse(bidBody, req.body))));
  people.post('/bids/:bidId/award', gate('people.bids', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.awardBid(actor(req), ws(req), id(req, 'bidId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/snapshots']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/snapshots', gate('insights.snapshots', AccessLevel.READ), async (req, res) =>
    res.json(await extend.listSnapshots(actor(req), ws(req))));
  insights.post('/snapshots', gate('insights.snapshots', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await extend.createSnapshot(actor(req), ws(req), parse(snapshotBody, req.body))));
  insights.post('/snapshots/:snapshotId/publish', gate('insights.snapshots', AccessLevel.UPDATE), async (req, res) =>
    res.json(await extend.publishSnapshot(actor(req), ws(req), id(req, 'snapshotId'))));

  return {
    extend,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
