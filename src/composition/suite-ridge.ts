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
  auditBody,
  dockBody,
  packingBody,
  partBody,
  preorderBody,
  standupBody,
  SuiteRidgeService,
  targetBody,
  visitBody,
} from '../services/suite-ridge.service.js';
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

export function createSuiteRidgeRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { ridge: SuiteRidgeService; mounts: readonly { path: string; router: Router }[] } {
  const ridge = new SuiteRidgeService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/visits']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/visits', gate('crm.visits', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listVisits(actor(req), ws(req))));
  crm.post('/visits', gate('crm.visits', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createVisit(actor(req), ws(req), parse(visitBody, req.body))));
  crm.post('/visits/:visitId/complete', gate('crm.visits', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.completeVisit(actor(req), ws(req), id(req, 'visitId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/packing']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/packing', gate('sales.packing', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listPacking(actor(req), ws(req))));
  sales.post('/packing', gate('sales.packing', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createPacking(actor(req), ws(req), parse(packingBody, req.body))));
  sales.post('/packing/:packingId/pack', gate('sales.packing', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.packSlip(actor(req), ws(req), id(req, 'packingId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/parts']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/parts', gate('service.parts', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listParts(actor(req), ws(req))));
  service.post('/parts', gate('service.parts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createPart(actor(req), ws(req), parse(partBody, req.body))));
  service.post('/parts/:partId/issue', gate('service.parts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.issuePart(actor(req), ws(req), id(req, 'partId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/audits']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/audits', gate('pos.audits', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listAudits(actor(req), ws(req))));
  pos.post('/audits', gate('pos.audits', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createAudit(actor(req), ws(req), parse(auditBody, req.body))));
  pos.post('/audits/:auditId/close', gate('pos.audits', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.closeAudit(actor(req), ws(req), id(req, 'auditId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/preorders']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/preorders', gate('store.preorders', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listPreorders(actor(req), ws(req))));
  store.post('/preorders', gate('store.preorders', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createPreorder(actor(req), ws(req), parse(preorderBody, req.body))));
  store.post('/preorders/:preorderId/confirm', gate('store.preorders', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.confirmPreorder(actor(req), ws(req), id(req, 'preorderId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/docks']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/docks', gate('supply.docks', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listDocks(actor(req), ws(req))));
  supply.post('/docks', gate('supply.docks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createDock(actor(req), ws(req), parse(dockBody, req.body))));
  supply.post('/docks/:dockId/book', gate('supply.docks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.bookDock(actor(req), ws(req), id(req, 'dockId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/standups']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/standups', gate('work.standups', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listStandups(actor(req), ws(req))));
  work.post('/standups', gate('work.standups', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createStandup(actor(req), ws(req), parse(standupBody, req.body))));
  work.post('/standups/:standupId/post', gate('work.standups', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.postStandup(actor(req), ws(req), id(req, 'standupId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/targets']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/targets', gate('insights.targets', AccessLevel.READ), async (req, res) =>
    res.json(await ridge.listTargets(actor(req), ws(req))));
  insights.post('/targets', gate('insights.targets', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await ridge.createTarget(actor(req), ws(req), parse(targetBody, req.body))));
  insights.post('/targets/:targetId/live', gate('insights.targets', AccessLevel.UPDATE), async (req, res) =>
    res.json(await ridge.liveTarget(actor(req), ws(req), id(req, 'targetId'))));

  return {
    ridge,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
