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
  asnBody,
  loanerBody,
  posDiscountBody,
  referralBody,
  restockBody,
  retrospectiveBody,
  sampleBody,
  SuiteHarborService,
  toolingBody,
} from '../services/suite-harbor.service.js';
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

export function createSuiteHarborRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { harbor: SuiteHarborService; mounts: readonly { path: string; router: Router }[] } {
  const harbor = new SuiteHarborService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/referrals']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/referrals', gate('crm.referrals', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listReferrals(actor(req), ws(req))));
  crm.post('/referrals', gate('crm.referrals', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createReferral(actor(req), ws(req), parse(referralBody, req.body))));
  crm.post('/referrals/:referralId/activate', gate('crm.referrals', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.activateReferral(actor(req), ws(req), id(req, 'referralId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/samples']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/samples', gate('sales.samples', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listSamples(actor(req), ws(req))));
  sales.post('/samples', gate('sales.samples', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createSample(actor(req), ws(req), parse(sampleBody, req.body))));
  sales.post('/samples/:sampleId/ship', gate('sales.samples', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.shipSample(actor(req), ws(req), id(req, 'sampleId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/discounts']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/discounts', gate('pos.discounts', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listDiscounts(actor(req), ws(req))));
  pos.post('/discounts', gate('pos.discounts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createDiscount(actor(req), ws(req), parse(posDiscountBody, req.body))));
  pos.post('/discounts/:discountId/activate', gate('pos.discounts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.activateDiscount(actor(req), ws(req), id(req, 'discountId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/restock']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/restock', gate('store.restock', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listRestock(actor(req), ws(req))));
  store.post('/restock', gate('store.restock', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createRestock(actor(req), ws(req), parse(restockBody, req.body))));
  store.post('/restock/:restockId/notify', gate('store.restock', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.notifyRestock(actor(req), ws(req), id(req, 'restockId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/asn']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/asn', gate('supply.asn', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listAsn(actor(req), ws(req))));
  supply.post('/asn', gate('supply.asn', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createAsn(actor(req), ws(req), parse(asnBody, req.body))));
  supply.post('/asn/:asnId/receive', gate('supply.asn', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.receiveAsn(actor(req), ws(req), id(req, 'asnId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/tooling']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/tooling', gate('manufacturing.tooling', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listTooling(actor(req), ws(req))));
  manufacturing.post('/tooling', gate('manufacturing.tooling', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createTooling(actor(req), ws(req), parse(toolingBody, req.body))));
  manufacturing.post('/tooling/:toolingId/issue', gate('manufacturing.tooling', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.issueTooling(actor(req), ws(req), id(req, 'toolingId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/loaners']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/loaners', gate('service.loaners', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listLoaners(actor(req), ws(req))));
  service.post('/loaners', gate('service.loaners', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createLoaner(actor(req), ws(req), parse(loanerBody, req.body))));
  service.post('/loaners/:loanerId/issue', gate('service.loaners', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.issueLoaner(actor(req), ws(req), id(req, 'loanerId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/retrospectives']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/retrospectives', gate('work.retrospectives', AccessLevel.READ), async (req, res) =>
    res.json(await harbor.listRetrospectives(actor(req), ws(req))));
  work.post('/retrospectives', gate('work.retrospectives', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await harbor.createRetrospective(actor(req), ws(req), parse(retrospectiveBody, req.body))));
  work.post('/retrospectives/:retrospectiveId/close', gate('work.retrospectives', AccessLevel.UPDATE), async (req, res) =>
    res.json(await harbor.closeRetrospective(actor(req), ws(req), id(req, 'retrospectiveId'))));

  return {
    harbor,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
    ],
  };
}
