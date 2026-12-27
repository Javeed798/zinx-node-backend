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
  annotationBody,
  cashCountBody,
  loadingBody,
  lookbookBody,
  parkingBody,
  qbrBody,
  spareRequestBody,
  SuiteMarshService,
  uniformBody,
} from '../services/suite-marsh.service.js';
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

export function createSuiteMarshRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { marsh: SuiteMarshService; mounts: readonly { path: string; router: Router }[] } {
  const marsh = new SuiteMarshService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/qbrs']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/qbrs', gate('crm.qbrs', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listQbrs(actor(req), ws(req))));
  crm.post('/qbrs', gate('crm.qbrs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createQbr(actor(req), ws(req), parse(qbrBody, req.body))));
  crm.post('/qbrs/:qbrId/hold', gate('crm.qbrs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.holdQbr(actor(req), ws(req), id(req, 'qbrId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/loading']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/loading', gate('sales.loading', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listLoading(actor(req), ws(req))));
  sales.post('/loading', gate('sales.loading', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createLoading(actor(req), ws(req), parse(loadingBody, req.body))));
  sales.post('/loading/:slipId/issue', gate('sales.loading', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.issueLoading(actor(req), ws(req), id(req, 'slipId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/spare-requests']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/spare-requests', gate('service.spare-requests', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listSpareRequests(actor(req), ws(req))));
  service.post('/spare-requests', gate('service.spare-requests', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createSpareRequest(actor(req), ws(req), parse(spareRequestBody, req.body))));
  service.post('/spare-requests/:requestId/request', gate('service.spare-requests', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.requestSpare(actor(req), ws(req), id(req, 'requestId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/cash-counts']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/cash-counts', gate('pos.cash-counts', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listCashCounts(actor(req), ws(req))));
  pos.post('/cash-counts', gate('pos.cash-counts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createCashCount(actor(req), ws(req), parse(cashCountBody, req.body))));
  pos.post('/cash-counts/:countId/count', gate('pos.cash-counts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.countCash(actor(req), ws(req), id(req, 'countId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/lookbooks']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/lookbooks', gate('store.lookbooks', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listLookbooks(actor(req), ws(req))));
  store.post('/lookbooks', gate('store.lookbooks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createLookbook(actor(req), ws(req), parse(lookbookBody, req.body))));
  store.post('/lookbooks/:lookbookId/publish', gate('store.lookbooks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.publishLookbook(actor(req), ws(req), id(req, 'lookbookId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/uniforms']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/uniforms', gate('people.uniforms', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listUniforms(actor(req), ws(req))));
  people.post('/uniforms', gate('people.uniforms', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createUniform(actor(req), ws(req), parse(uniformBody, req.body))));
  people.post('/uniforms/:uniformId/issue', gate('people.uniforms', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.issueUniform(actor(req), ws(req), id(req, 'uniformId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/parking']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/parking', gate('work.parking', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listParking(actor(req), ws(req))));
  work.post('/parking', gate('work.parking', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createParking(actor(req), ws(req), parse(parkingBody, req.body))));
  work.post('/parking/:parkingId/park', gate('work.parking', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.parkItem(actor(req), ws(req), id(req, 'parkingId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/annotations']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/annotations', gate('insights.annotations', AccessLevel.READ), async (req, res) =>
    res.json(await marsh.listAnnotations(actor(req), ws(req))));
  insights.post('/annotations', gate('insights.annotations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await marsh.createAnnotation(actor(req), ws(req), parse(annotationBody, req.body))));
  insights.post('/annotations/:annotationId/post', gate('insights.annotations', AccessLevel.UPDATE), async (req, res) =>
    res.json(await marsh.postAnnotation(actor(req), ws(req), id(req, 'annotationId'))));

  return {
    marsh,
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
