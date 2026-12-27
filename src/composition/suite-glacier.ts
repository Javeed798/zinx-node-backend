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
  actionPlanBody,
  bankTransferBody,
  batchBody,
  careBody,
  expiryBody,
  payoutBody,
  pickExceptionBody,
  SuiteGlacierService,
  windowBody,
} from '../services/suite-glacier.service.js';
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

export function createSuiteGlacierRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { glacier: SuiteGlacierService; mounts: readonly { path: string; router: Router }[] } {
  const glacier = new SuiteGlacierService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/action-plans']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/action-plans', gate('crm.action-plans', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listActionPlans(actor(req), ws(req))));
  crm.post('/action-plans', gate('crm.action-plans', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createActionPlan(actor(req), ws(req), parse(actionPlanBody, req.body))));
  crm.post('/action-plans/:planId/agree', gate('crm.action-plans', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.agreeActionPlan(actor(req), ws(req), id(req, 'planId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/pick-exceptions']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/pick-exceptions', gate('sales.pick-exceptions', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listPickExceptions(actor(req), ws(req))));
  sales.post('/pick-exceptions', gate('sales.pick-exceptions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createPickException(actor(req), ws(req), parse(pickExceptionBody, req.body))));
  sales.post('/pick-exceptions/:exceptionId/log', gate('sales.pick-exceptions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.logPickException(actor(req), ws(req), id(req, 'exceptionId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/windows']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/windows', gate('service.windows', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listWindows(actor(req), ws(req))));
  service.post('/windows', gate('service.windows', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createWindow(actor(req), ws(req), parse(windowBody, req.body))));
  service.post('/windows/:windowId/schedule', gate('service.windows', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.scheduleWindow(actor(req), ws(req), id(req, 'windowId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/payouts']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/payouts', gate('pos.payouts', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listPayouts(actor(req), ws(req))));
  pos.post('/payouts', gate('pos.payouts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createPayout(actor(req), ws(req), parse(payoutBody, req.body))));
  pos.post('/payouts/:payoutId/post', gate('pos.payouts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.postPayout(actor(req), ws(req), id(req, 'payoutId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/care']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/care', gate('store.care', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listCare(actor(req), ws(req))));
  store.post('/care', gate('store.care', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createCare(actor(req), ws(req), parse(careBody, req.body))));
  store.post('/care/:careId/publish', gate('store.care', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.publishCare(actor(req), ws(req), id(req, 'careId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/expiry']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/expiry', gate('supply.expiry', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listExpiry(actor(req), ws(req))));
  supply.post('/expiry', gate('supply.expiry', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createExpiry(actor(req), ws(req), parse(expiryBody, req.body))));
  supply.post('/expiry/:expiryId/flag', gate('supply.expiry', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.flagExpiry(actor(req), ws(req), id(req, 'expiryId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/batches']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/batches', gate('manufacturing.batches', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listBatches(actor(req), ws(req))));
  manufacturing.post('/batches', gate('manufacturing.batches', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createBatch(actor(req), ws(req), parse(batchBody, req.body))));
  manufacturing.post('/batches/:batchId/release', gate('manufacturing.batches', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.releaseBatch(actor(req), ws(req), id(req, 'batchId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/bank-transfers']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/bank-transfers', gate('finance.bank-transfers', AccessLevel.READ), async (req, res) =>
    res.json(await glacier.listBankTransfers(actor(req), ws(req))));
  finance.post('/bank-transfers', gate('finance.bank-transfers', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await glacier.createBankTransfer(actor(req), ws(req), parse(bankTransferBody, req.body))));
  finance.post('/bank-transfers/:transferId/send', gate('finance.bank-transfers', AccessLevel.UPDATE), async (req, res) =>
    res.json(await glacier.sendBankTransfer(actor(req), ws(req), id(req, 'transferId'))));

  return {
    glacier,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
    ],
  };
}
