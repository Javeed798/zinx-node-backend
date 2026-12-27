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
  advanceBody,
  afterHoursBody,
  calibrationBody,
  floatBody,
  pickupBody,
  putawayExceptionBody,
  SuiteDeltaService,
  waitlistBody,
  winBackBody,
} from '../services/suite-delta.service.js';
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

export function createSuiteDeltaRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { delta: SuiteDeltaService; mounts: readonly { path: string; router: Router }[] } {
  const delta = new SuiteDeltaService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/win-backs']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/win-backs', gate('crm.win-backs', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listWinBacks(actor(req), ws(req))));
  crm.post('/win-backs', gate('crm.win-backs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createWinBack(actor(req), ws(req), parse(winBackBody, req.body))));
  crm.post('/win-backs/:winBackId/offer', gate('crm.win-backs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.offerWinBack(actor(req), ws(req), id(req, 'winBackId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/pickups']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/pickups', gate('sales.pickups', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listPickups(actor(req), ws(req))));
  sales.post('/pickups', gate('sales.pickups', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createPickup(actor(req), ws(req), parse(pickupBody, req.body))));
  sales.post('/pickups/:pickupId/schedule', gate('sales.pickups', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.schedulePickup(actor(req), ws(req), id(req, 'pickupId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/after-hours']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/after-hours', gate('service.after-hours', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listAfterHours(actor(req), ws(req))));
  service.post('/after-hours', gate('service.after-hours', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createAfterHours(actor(req), ws(req), parse(afterHoursBody, req.body))));
  service.post('/after-hours/:noteId/log', gate('service.after-hours', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.logAfterHours(actor(req), ws(req), id(req, 'noteId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/floats']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/floats', gate('pos.floats', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listFloats(actor(req), ws(req))));
  pos.post('/floats', gate('pos.floats', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createFloat(actor(req), ws(req), parse(floatBody, req.body))));
  pos.post('/floats/:floatId/request', gate('pos.floats', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.requestFloat(actor(req), ws(req), id(req, 'floatId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/waitlists']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/waitlists', gate('store.waitlists', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listWaitlists(actor(req), ws(req))));
  store.post('/waitlists', gate('store.waitlists', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createWaitlist(actor(req), ws(req), parse(waitlistBody, req.body))));
  store.post('/waitlists/:waitlistId/waitlist', gate('store.waitlists', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.waitlistItem(actor(req), ws(req), id(req, 'waitlistId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/putaway-exceptions']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/putaway-exceptions', gate('supply.putaway-exceptions', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listPutawayExceptions(actor(req), ws(req))));
  supply.post('/putaway-exceptions', gate('supply.putaway-exceptions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createPutawayException(actor(req), ws(req), parse(putawayExceptionBody, req.body))));
  supply.post('/putaway-exceptions/:exceptionId/log', gate('supply.putaway-exceptions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.logPutawayException(actor(req), ws(req), id(req, 'exceptionId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/calibration']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/calibration', gate('manufacturing.calibration', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listCalibration(actor(req), ws(req))));
  manufacturing.post('/calibration', gate('manufacturing.calibration', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createCalibration(actor(req), ws(req), parse(calibrationBody, req.body))));
  manufacturing.post('/calibration/:calibrationId/calibrate', gate('manufacturing.calibration', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.calibrateTool(actor(req), ws(req), id(req, 'calibrationId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/advances']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/advances', gate('finance.advances', AccessLevel.READ), async (req, res) =>
    res.json(await delta.listAdvances(actor(req), ws(req))));
  finance.post('/advances', gate('finance.advances', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await delta.createAdvance(actor(req), ws(req), parse(advanceBody, req.body))));
  finance.post('/advances/:advanceId/pay', gate('finance.advances', AccessLevel.UPDATE), async (req, res) =>
    res.json(await delta.payAdvance(actor(req), ws(req), id(req, 'advanceId'))));

  return {
    delta,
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
