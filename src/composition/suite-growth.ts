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
  bioBody,
  bioLinkBody,
  checkoutBody,
  checkoutPayBody,
  deckBody,
  engagementBody,
  hoursBody,
  listingBody,
  loyaltyMemberBody,
  loyaltyPointsBody,
  loyaltyProgramBody,
  practiceClientBody,
  replyBody,
  routeBody,
  slideBody,
  spaceBody,
  stopBody,
  SuiteGrowthService,
  threadBody,
} from '../services/suite-growth.service.js';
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

export function createSuiteGrowthRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { growth: SuiteGrowthService; mounts: readonly { path: string; router: Router }[] } {
  const growth = new SuiteGrowthService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/loyalty', '/listings', '/bio']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/loyalty', gate('crm.success.loyalty', AccessLevel.READ), async (req, res) => res.json(await growth.listLoyalty(actor(req), ws(req))));
  crm.post('/loyalty', gate('crm.success.loyalty', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createLoyalty(actor(req), ws(req), parse(loyaltyProgramBody, req.body))));
  crm.post('/loyalty/:programId/members', gate('crm.success.loyalty', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.addLoyaltyMember(actor(req), ws(req), id(req, 'programId'), parse(loyaltyMemberBody, req.body))));
  crm.post('/loyalty/members/:memberId/points', gate('crm.success.loyalty', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.adjustLoyaltyPoints(actor(req), ws(req), id(req, 'memberId'), parse(loyaltyPointsBody, req.body))));
  crm.get('/listings', gate('crm.marketing.listings', AccessLevel.READ), async (req, res) => res.json(await growth.listListings(actor(req), ws(req))));
  crm.post('/listings', gate('crm.marketing.listings', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createListing(actor(req), ws(req), parse(listingBody, req.body))));
  crm.post('/listings/:listingId/publish', gate('crm.marketing.listings', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishListing(actor(req), ws(req), id(req, 'listingId'), true)));
  crm.get('/bio', gate('crm.marketing.bio', AccessLevel.READ), async (req, res) => res.json(await growth.listBios(actor(req), ws(req))));
  crm.post('/bio', gate('crm.marketing.bio', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createBio(actor(req), ws(req), parse(bioBody, req.body))));
  crm.post('/bio/:pageId/links', gate('crm.marketing.bio', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.addBioLink(actor(req), ws(req), id(req, 'pageId'), parse(bioLinkBody, req.body))));
  crm.post('/bio/:pageId/publish', gate('crm.marketing.bio', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishBio(actor(req), ws(req), id(req, 'pageId'), true)));

  const work = Router({ mergeParams: true });
  work.use(owned(['/community', '/presentations']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/community', gate('work.community', AccessLevel.READ), async (req, res) => res.json(await growth.listSpaces(actor(req), ws(req))));
  work.post('/community', gate('work.community', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createSpace(actor(req), ws(req), parse(spaceBody, req.body))));
  work.post('/community/:spaceId/threads', gate('work.community', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createThread(actor(req), ws(req), id(req, 'spaceId'), parse(threadBody, req.body))));
  work.post('/community/threads/:threadId/replies', gate('work.community', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.addReply(actor(req), ws(req), id(req, 'threadId'), parse(replyBody, req.body))));
  work.get('/presentations', gate('work.presentations', AccessLevel.READ), async (req, res) => res.json(await growth.listDecks(actor(req), ws(req))));
  work.post('/presentations', gate('work.presentations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createDeck(actor(req), ws(req), parse(deckBody, req.body))));
  work.post('/presentations/:deckId/slides', gate('work.presentations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.addSlide(actor(req), ws(req), id(req, 'deckId'), parse(slideBody, req.body))));
  work.post('/presentations/:deckId/publish', gate('work.presentations', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishDeck(actor(req), ws(req), id(req, 'deckId'), true)));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/routes']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/routes', gate('sales.routes', AccessLevel.READ), async (req, res) => res.json(await growth.listRoutes(actor(req), ws(req))));
  sales.post('/routes', gate('sales.routes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createRoute(actor(req), ws(req), parse(routeBody, req.body))));
  sales.post('/routes/:planId/stops', gate('sales.routes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.addStop(actor(req), ws(req), id(req, 'planId'), parse(stopBody, req.body))));
  sales.post('/routes/stops/:stopId/visit', gate('sales.routes', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.markStop(actor(req), ws(req), id(req, 'stopId'), true)));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/checkout', '/practice']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/checkout', gate('finance.checkout', AccessLevel.READ), async (req, res) => res.json(await growth.listCheckout(actor(req), ws(req))));
  finance.post('/checkout', gate('finance.checkout', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createCheckout(actor(req), ws(req), parse(checkoutBody, req.body))));
  finance.post('/checkout/:pageId/publish', gate('finance.checkout', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishCheckout(actor(req), ws(req), id(req, 'pageId'), true)));
  finance.get('/practice', gate('finance.practice', AccessLevel.READ), async (req, res) => res.json(await growth.listPractice(actor(req), ws(req))));
  finance.post('/practice', gate('finance.practice', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createPracticeClient(actor(req), ws(req), parse(practiceClientBody, req.body))));
  finance.post('/practice/:clientId/engagements', gate('finance.practice', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createEngagement(actor(req), ws(req), id(req, 'clientId'), parse(engagementBody, req.body))));
  finance.post('/practice/engagements/:engagementId/hours', gate('finance.practice', AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.addEngagementHours(actor(req), ws(req), id(req, 'engagementId'), parse(hoursBody, req.body))));

  const pub = Router();
  pub.get('/deck/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicDeck(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/listings/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicListing(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/bio/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicBio(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/checkout/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicCheckout(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.post('/checkout/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await growth.payCheckout(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(checkoutPayBody, req.body))));

  return {
    growth,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
