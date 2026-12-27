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
  blockerBody,
  breachBody,
  demoBody,
  exceptionBody,
  guideBody,
  premiumBody,
  raincheckBody,
  SuiteFjordService,
  watchlistBody,
} from '../services/suite-fjord.service.js';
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

export function createSuiteFjordRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { fjord: SuiteFjordService; mounts: readonly { path: string; router: Router }[] } {
  const fjord = new SuiteFjordService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/demos']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/demos', gate('crm.demos', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listDemos(actor(req), ws(req))));
  crm.post('/demos', gate('crm.demos', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createDemo(actor(req), ws(req), parse(demoBody, req.body))));
  crm.post('/demos/:demoId/schedule', gate('crm.demos', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.scheduleDemo(actor(req), ws(req), id(req, 'demoId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/exceptions']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/exceptions', gate('sales.exceptions', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listExceptions(actor(req), ws(req))));
  sales.post('/exceptions', gate('sales.exceptions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createException(actor(req), ws(req), parse(exceptionBody, req.body))));
  sales.post('/exceptions/:exceptionId/log', gate('sales.exceptions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.logException(actor(req), ws(req), id(req, 'exceptionId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/breaches']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/breaches', gate('service.breaches', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listBreaches(actor(req), ws(req))));
  service.post('/breaches', gate('service.breaches', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createBreach(actor(req), ws(req), parse(breachBody, req.body))));
  service.post('/breaches/:breachId/raise', gate('service.breaches', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.raiseBreach(actor(req), ws(req), id(req, 'breachId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/rainchecks']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/rainchecks', gate('pos.rainchecks', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listRainchecks(actor(req), ws(req))));
  pos.post('/rainchecks', gate('pos.rainchecks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createRaincheck(actor(req), ws(req), parse(raincheckBody, req.body))));
  pos.post('/rainchecks/:raincheckId/issue', gate('pos.rainchecks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.issueRaincheck(actor(req), ws(req), id(req, 'raincheckId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/guides']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/guides', gate('store.guides', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listGuides(actor(req), ws(req))));
  store.post('/guides', gate('store.guides', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createGuide(actor(req), ws(req), parse(guideBody, req.body))));
  store.post('/guides/:guideId/publish', gate('store.guides', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.publishGuide(actor(req), ws(req), id(req, 'guideId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/premiums']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/premiums', gate('people.premiums', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listPremiums(actor(req), ws(req))));
  people.post('/premiums', gate('people.premiums', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createPremium(actor(req), ws(req), parse(premiumBody, req.body))));
  people.post('/premiums/:premiumId/approve', gate('people.premiums', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.approvePremium(actor(req), ws(req), id(req, 'premiumId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/blockers']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/blockers', gate('work.blockers', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listBlockers(actor(req), ws(req))));
  work.post('/blockers', gate('work.blockers', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createBlocker(actor(req), ws(req), parse(blockerBody, req.body))));
  work.post('/blockers/:blockerId/raise', gate('work.blockers', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.raiseBlocker(actor(req), ws(req), id(req, 'blockerId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/watchlists']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/watchlists', gate('insights.watchlists', AccessLevel.READ), async (req, res) =>
    res.json(await fjord.listWatchlists(actor(req), ws(req))));
  insights.post('/watchlists', gate('insights.watchlists', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await fjord.createWatchlist(actor(req), ws(req), parse(watchlistBody, req.body))));
  insights.post('/watchlists/:watchlistId/watch', gate('insights.watchlists', AccessLevel.UPDATE), async (req, res) =>
    res.json(await fjord.watchWatchlist(actor(req), ws(req), id(req, 'watchlistId'))));

  return {
    fjord,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
