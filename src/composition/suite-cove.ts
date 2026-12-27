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
  chargebackBody,
  clearanceBody,
  disputeBody,
  knownErrorBody,
  recallBody,
  referenceBody,
  registryBody,
  SuiteCoveService,
  voidBody,
} from '../services/suite-cove.service.js';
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

export function createSuiteCoveRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { cove: SuiteCoveService; mounts: readonly { path: string; router: Router }[] } {
  const cove = new SuiteCoveService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/references']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/references', gate('crm.references', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listReferences(actor(req), ws(req))));
  crm.post('/references', gate('crm.references', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createReference(actor(req), ws(req), parse(referenceBody, req.body))));
  crm.post('/references/:referenceId/confirm', gate('crm.references', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.confirmReference(actor(req), ws(req), id(req, 'referenceId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/disputes']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/disputes', gate('sales.disputes', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listDisputes(actor(req), ws(req))));
  sales.post('/disputes', gate('sales.disputes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createDispute(actor(req), ws(req), parse(disputeBody, req.body))));
  sales.post('/disputes/:disputeId/file', gate('sales.disputes', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.fileDispute(actor(req), ws(req), id(req, 'disputeId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/known-errors']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/known-errors', gate('service.known-errors', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listKnownErrors(actor(req), ws(req))));
  service.post('/known-errors', gate('service.known-errors', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createKnownError(actor(req), ws(req), parse(knownErrorBody, req.body))));
  service.post('/known-errors/:errorId/publish', gate('service.known-errors', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.publishKnownError(actor(req), ws(req), id(req, 'errorId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/voids']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/voids', gate('pos.voids', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listVoids(actor(req), ws(req))));
  pos.post('/voids', gate('pos.voids', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createVoid(actor(req), ws(req), parse(voidBody, req.body))));
  pos.post('/voids/:voidId/void', gate('pos.voids', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.voidReceipt(actor(req), ws(req), id(req, 'voidId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/registries']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/registries', gate('store.registries', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listRegistries(actor(req), ws(req))));
  store.post('/registries', gate('store.registries', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createRegistry(actor(req), ws(req), parse(registryBody, req.body))));
  store.post('/registries/:registryId/list', gate('store.registries', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.listRegistry(actor(req), ws(req), id(req, 'registryId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/recalls']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/recalls', gate('supply.recalls', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listRecalls(actor(req), ws(req))));
  supply.post('/recalls', gate('supply.recalls', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createRecall(actor(req), ws(req), parse(recallBody, req.body))));
  supply.post('/recalls/:recallId/recall', gate('supply.recalls', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.recallLot(actor(req), ws(req), id(req, 'recallId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/clearance']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/clearance', gate('manufacturing.clearance', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listClearances(actor(req), ws(req))));
  manufacturing.post('/clearance', gate('manufacturing.clearance', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createClearance(actor(req), ws(req), parse(clearanceBody, req.body))));
  manufacturing.post('/clearance/:clearanceId/clear', gate('manufacturing.clearance', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.clearLine(actor(req), ws(req), id(req, 'clearanceId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/chargebacks']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/chargebacks', gate('finance.chargebacks', AccessLevel.READ), async (req, res) =>
    res.json(await cove.listChargebacks(actor(req), ws(req))));
  finance.post('/chargebacks', gate('finance.chargebacks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cove.createChargeback(actor(req), ws(req), parse(chargebackBody, req.body))));
  finance.post('/chargebacks/:chargebackId/post', gate('finance.chargebacks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cove.postChargeback(actor(req), ws(req), id(req, 'chargebackId'))));

  return {
    cove,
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
