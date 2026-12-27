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
  customerAssetBody,
  dependencyBody,
  emissionBody,
  giftReceiptBody,
  profitabilityBody,
  recommendationBody,
  renewalBody,
  SuiteMesaService,
  transportBody,
} from '../services/suite-mesa.service.js';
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

export function createSuiteMesaRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { mesa: SuiteMesaService; mounts: readonly { path: string; router: Router }[] } {
  const mesa = new SuiteMesaService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/renewals']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/renewals', gate('sales.renewals', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listRenewals(actor(req), ws(req))));
  sales.post('/renewals', gate('sales.renewals', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createRenewal(actor(req), ws(req), parse(renewalBody, req.body))));
  sales.post('/renewals/:renewalId/renew', gate('sales.renewals', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.renewContract(actor(req), ws(req), id(req, 'renewalId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/customer-assets']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/customer-assets', gate('service.customer-assets', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listCustomerAssets(actor(req), ws(req))));
  service.post('/customer-assets', gate('service.customer-assets', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createCustomerAsset(actor(req), ws(req), parse(customerAssetBody, req.body))));
  service.post('/customer-assets/:assetId/install', gate('service.customer-assets', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.installCustomerAsset(actor(req), ws(req), id(req, 'assetId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/transport']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/transport', gate('supply.transport', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listTransport(actor(req), ws(req))));
  supply.post('/transport', gate('supply.transport', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createTransport(actor(req), ws(req), parse(transportBody, req.body))));
  supply.post('/transport/:transportId/dispatch', gate('supply.transport', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.dispatchTransport(actor(req), ws(req), id(req, 'transportId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/recommendations']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/recommendations', gate('store.recommendations', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listRecommendations(actor(req), ws(req))));
  store.post('/recommendations', gate('store.recommendations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createRecommendation(actor(req), ws(req), parse(recommendationBody, req.body))));
  store.post('/recommendations/:recommendationId/publish', gate('store.recommendations', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.publishRecommendation(actor(req), ws(req), id(req, 'recommendationId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/gift-receipts']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/gift-receipts', gate('pos.gift-receipts', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listGiftReceipts(actor(req), ws(req))));
  pos.post('/gift-receipts', gate('pos.gift-receipts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createGiftReceipt(actor(req), ws(req), parse(giftReceiptBody, req.body))));
  pos.post('/gift-receipts/:receiptId/issue', gate('pos.gift-receipts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.issueGiftReceipt(actor(req), ws(req), id(req, 'receiptId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/profitability']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/profitability', gate('finance.profitability', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listProfitability(actor(req), ws(req))));
  finance.post('/profitability', gate('finance.profitability', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createProfitability(actor(req), ws(req), parse(profitabilityBody, req.body))));
  finance.post('/profitability/:profitabilityId/post', gate('finance.profitability', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.postProfitability(actor(req), ws(req), id(req, 'profitabilityId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/dependencies']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/dependencies', gate('work.dependencies', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listDependencies(actor(req), ws(req))));
  work.post('/dependencies', gate('work.dependencies', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createDependency(actor(req), ws(req), parse(dependencyBody, req.body))));
  work.post('/dependencies/:dependencyId/link', gate('work.dependencies', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.linkDependency(actor(req), ws(req), id(req, 'dependencyId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/emissions']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/emissions', gate('insights.emissions', AccessLevel.READ), async (req, res) =>
    res.json(await mesa.listEmissions(actor(req), ws(req))));
  insights.post('/emissions', gate('insights.emissions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await mesa.createEmission(actor(req), ws(req), parse(emissionBody, req.body))));
  insights.post('/emissions/:emissionId/log', gate('insights.emissions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await mesa.logEmission(actor(req), ws(req), id(req, 'emissionId'))));

  return {
    mesa,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
