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
  backupBody,
  carePlanBody,
  embeddedBody,
  iotBody,
  marketplaceBody,
  partnerFulfillmentBody,
  phishingBody,
  privilegedAccessBody,
  SuiteShoalService,
  vanStockBody,
} from '../services/suite-shoal.service.js';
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

export function createSuiteShoalRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { shoal: SuiteShoalService; mounts: readonly { path: string; router: Router }[] } {
  const shoal = new SuiteShoalService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/iot']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/iot', gate('manufacturing.iot', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listIot(actor(req), ws(req))));
  manufacturing.post('/iot', gate('manufacturing.iot', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createIot(actor(req), ws(req), parse(iotBody, req.body))));
  manufacturing.post('/iot/:assetId/connect', gate('manufacturing.iot', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.connectIot(actor(req), ws(req), id(req, 'assetId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/embedded']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/embedded', gate('insights.embedded', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listEmbedded(actor(req), ws(req))));
  insights.post('/embedded', gate('insights.embedded', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createEmbedded(actor(req), ws(req), parse(embeddedBody, req.body))));
  insights.post('/embedded/:boardId/embed', gate('insights.embedded', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.embedBoard(actor(req), ws(req), id(req, 'boardId'))));

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/care-plans']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/care-plans', gate('crm.care-plans', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listCarePlans(actor(req), ws(req))));
  crm.post('/care-plans', gate('crm.care-plans', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createCarePlan(actor(req), ws(req), parse(carePlanBody, req.body))));
  crm.post('/care-plans/:planId/activate', gate('crm.care-plans', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.activateCarePlan(actor(req), ws(req), id(req, 'planId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/van-stock', '/partner-fulfillment']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/van-stock', gate('supply.van-stock', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listVanStock(actor(req), ws(req))));
  supply.post('/van-stock', gate('supply.van-stock', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createVanStock(actor(req), ws(req), parse(vanStockBody, req.body))));
  supply.post('/van-stock/:stockId/stock', gate('supply.van-stock', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.stockVan(actor(req), ws(req), id(req, 'stockId'))));
  supply.get('/partner-fulfillment', gate('supply.partner-fulfillment', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listPartnerFulfillment(actor(req), ws(req))));
  supply.post('/partner-fulfillment', gate('supply.partner-fulfillment', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createPartnerFulfillment(actor(req), ws(req), parse(partnerFulfillmentBody, req.body))));
  supply.post('/partner-fulfillment/:orderId/hand-off', gate('supply.partner-fulfillment', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.handOffPartnerFulfillment(actor(req), ws(req), id(req, 'orderId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/marketplace']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/marketplace', gate('store.marketplace', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listMarketplace(actor(req), ws(req))));
  store.post('/marketplace', gate('store.marketplace', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createMarketplace(actor(req), ws(req), parse(marketplaceBody, req.body))));
  store.post('/marketplace/:listingId/list', gate('store.marketplace', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.listMarketplaceItem(actor(req), ws(req), id(req, 'listingId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/privileged-access', '/phishing']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/privileged-access', gate('people.privileged-access', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listPrivilegedAccess(actor(req), ws(req))));
  people.post('/privileged-access', gate('people.privileged-access', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createPrivilegedAccess(actor(req), ws(req), parse(privilegedAccessBody, req.body))));
  people.post('/privileged-access/:accessId/grant', gate('people.privileged-access', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.grantPrivilegedAccess(actor(req), ws(req), id(req, 'accessId'))));
  people.get('/phishing', gate('people.phishing', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listPhishing(actor(req), ws(req))));
  people.post('/phishing', gate('people.phishing', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createPhishing(actor(req), ws(req), parse(phishingBody, req.body))));
  people.post('/phishing/:campaignId/record', gate('people.phishing', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.recordPhishing(actor(req), ws(req), id(req, 'campaignId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/backups']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/backups', gate('work.backups', AccessLevel.READ), async (req, res) =>
    res.json(await shoal.listBackups(actor(req), ws(req))));
  work.post('/backups', gate('work.backups', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await shoal.createBackup(actor(req), ws(req), parse(backupBody, req.body))));
  work.post('/backups/:backupId/restore', gate('work.backups', AccessLevel.UPDATE), async (req, res) =>
    res.json(await shoal.restoreBackup(actor(req), ws(req), id(req, 'backupId'))));

  return {
    shoal,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
    ],
  };
}
