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
  cartBody,
  dealRoomBody,
  holdBody,
  instructionBody,
  quarantineBody,
  scheduleBody,
  signalBody,
  SuiteScaleService,
  tagBody,
} from '../services/suite-scale.service.js';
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

export function createSuiteScaleRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { scale: SuiteScaleService; mounts: readonly { path: string; router: Router }[] } {
  const scale = new SuiteScaleService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/signals', '/deal-rooms']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/signals', gate('crm.signals', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listSignals(actor(req), ws(req))));
  crm.post('/signals', gate('crm.signals', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createSignal(actor(req), ws(req), parse(signalBody, req.body))));
  crm.post('/signals/:signalId/track', gate('crm.signals', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.trackSignal(actor(req), ws(req), id(req, 'signalId'))));
  crm.get('/deal-rooms', gate('crm.deal-rooms', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listDealRooms(actor(req), ws(req))));
  crm.post('/deal-rooms', gate('crm.deal-rooms', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createDealRoom(actor(req), ws(req), parse(dealRoomBody, req.body))));
  crm.post('/deal-rooms/:roomId/open', gate('crm.deal-rooms', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.openDealRoom(actor(req), ws(req), id(req, 'roomId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/tags']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/tags', gate('service.tags', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listTags(actor(req), ws(req))));
  service.post('/tags', gate('service.tags', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createTag(actor(req), ws(req), parse(tagBody, req.body))));
  service.post('/tags/:tagId/activate', gate('service.tags', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.activateTag(actor(req), ws(req), id(req, 'tagId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/holds']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/holds', gate('pos.holds', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listHolds(actor(req), ws(req))));
  pos.post('/holds', gate('pos.holds', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createHold(actor(req), ws(req), parse(holdBody, req.body))));
  pos.post('/holds/:holdId/park', gate('pos.holds', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.parkHold(actor(req), ws(req), id(req, 'holdId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/carts']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/carts', gate('store.carts', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listCarts(actor(req), ws(req))));
  store.post('/carts', gate('store.carts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createCart(actor(req), ws(req), parse(cartBody, req.body))));
  store.post('/carts/:cartId/follow', gate('store.carts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.followCart(actor(req), ws(req), id(req, 'cartId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/quarantine']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/quarantine', gate('supply.quarantine', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listQuarantine(actor(req), ws(req))));
  supply.post('/quarantine', gate('supply.quarantine', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createQuarantine(actor(req), ws(req), parse(quarantineBody, req.body))));
  supply.post('/quarantine/:holdId/hold', gate('supply.quarantine', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.holdQuarantine(actor(req), ws(req), id(req, 'holdId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/instructions']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/instructions', gate('manufacturing.instructions', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listInstructions(actor(req), ws(req))));
  manufacturing.post('/instructions', gate('manufacturing.instructions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createInstruction(actor(req), ws(req), parse(instructionBody, req.body))));
  manufacturing.post('/instructions/:instructionId/publish', gate('manufacturing.instructions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.publishInstruction(actor(req), ws(req), id(req, 'instructionId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/schedules']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/schedules', gate('insights.schedules', AccessLevel.READ), async (req, res) =>
    res.json(await scale.listSchedules(actor(req), ws(req))));
  insights.post('/schedules', gate('insights.schedules', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await scale.createSchedule(actor(req), ws(req), parse(scheduleBody, req.body))));
  insights.post('/schedules/:scheduleId/activate', gate('insights.schedules', AccessLevel.UPDATE), async (req, res) =>
    res.json(await scale.activateSchedule(actor(req), ws(req), id(req, 'scheduleId'))));

  return {
    scale,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
