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
  depositBody,
  handoverBody,
  holdBody,
  layawayBody,
  mileageBody,
  palletBody,
  pickupBody,
  reviewBody,
  SuiteBeaconService,
} from '../services/suite-beacon.service.js';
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

export function createSuiteBeaconRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { beacon: SuiteBeaconService; mounts: readonly { path: string; router: Router }[] } {
  const beacon = new SuiteBeaconService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/reviews']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/reviews', gate('crm.reviews', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listReviews(actor(req), ws(req))));
  crm.post('/reviews', gate('crm.reviews', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createReview(actor(req), ws(req), parse(reviewBody, req.body))));
  crm.post('/reviews/:reviewId/close', gate('crm.reviews', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.closeReview(actor(req), ws(req), id(req, 'reviewId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/holds']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/holds', gate('sales.holds', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listHolds(actor(req), ws(req))));
  sales.post('/holds', gate('sales.holds', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createHold(actor(req), ws(req), parse(holdBody, req.body))));
  sales.post('/holds/:holdId/hold', gate('sales.holds', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.holdCredit(actor(req), ws(req), id(req, 'holdId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/layaway']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/layaway', gate('pos.layaway', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listLayaway(actor(req), ws(req))));
  pos.post('/layaway', gate('pos.layaway', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createLayaway(actor(req), ws(req), parse(layawayBody, req.body))));
  pos.post('/layaway/:layawayId/reserve', gate('pos.layaway', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.reserveLayaway(actor(req), ws(req), id(req, 'layawayId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/pickup']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/pickup', gate('store.pickup', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listPickup(actor(req), ws(req))));
  store.post('/pickup', gate('store.pickup', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createPickup(actor(req), ws(req), parse(pickupBody, req.body))));
  store.post('/pickup/:pickupId/ready', gate('store.pickup', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.readyPickup(actor(req), ws(req), id(req, 'pickupId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/pallets']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/pallets', gate('supply.pallets', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listPallets(actor(req), ws(req))));
  supply.post('/pallets', gate('supply.pallets', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createPallet(actor(req), ws(req), parse(palletBody, req.body))));
  supply.post('/pallets/:palletId/stage', gate('supply.pallets', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.stagePallet(actor(req), ws(req), id(req, 'palletId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/handover']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/handover', gate('manufacturing.handover', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listHandover(actor(req), ws(req))));
  manufacturing.post('/handover', gate('manufacturing.handover', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createHandover(actor(req), ws(req), parse(handoverBody, req.body))));
  manufacturing.post('/handover/:handoverId/accept', gate('manufacturing.handover', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.acceptHandover(actor(req), ws(req), id(req, 'handoverId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/deposits']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/deposits', gate('finance.deposits', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listDeposits(actor(req), ws(req))));
  finance.post('/deposits', gate('finance.deposits', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createDeposit(actor(req), ws(req), parse(depositBody, req.body))));
  finance.post('/deposits/:depositId/post', gate('finance.deposits', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.postDeposit(actor(req), ws(req), id(req, 'depositId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/mileage']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/mileage', gate('people.mileage', AccessLevel.READ), async (req, res) =>
    res.json(await beacon.listMileage(actor(req), ws(req))));
  people.post('/mileage', gate('people.mileage', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await beacon.createMileage(actor(req), ws(req), parse(mileageBody, req.body))));
  people.post('/mileage/:mileageId/approve', gate('people.mileage', AccessLevel.UPDATE), async (req, res) =>
    res.json(await beacon.approveMileage(actor(req), ws(req), id(req, 'mileageId'))));

  return {
    beacon,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
    ],
  };
}
