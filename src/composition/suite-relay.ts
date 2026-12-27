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
  appointmentBody,
  bundleBody,
  commentBody,
  decisionBody,
  posReturnBody,
  replenishmentBody,
  reworkBody,
  SuiteRelayService,
  winLossBody,
} from '../services/suite-relay.service.js';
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

export function createSuiteRelayRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { relay: SuiteRelayService; mounts: readonly { path: string; router: Router }[] } {
  const relay = new SuiteRelayService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/win-loss']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/win-loss', gate('crm.win-loss', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listWinLoss(actor(req), ws(req))));
  crm.post('/win-loss', gate('crm.win-loss', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createWinLoss(actor(req), ws(req), parse(winLossBody, req.body))));
  crm.post('/win-loss/:reasonId/activate', gate('crm.win-loss', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.activateWinLoss(actor(req), ws(req), id(req, 'reasonId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/returns']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/returns', gate('pos.returns', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listReturns(actor(req), ws(req))));
  pos.post('/returns', gate('pos.returns', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createReturn(actor(req), ws(req), parse(posReturnBody, req.body))));
  pos.post('/returns/:returnId/refund', gate('pos.returns', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.refundReturn(actor(req), ws(req), id(req, 'returnId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/bundles']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/bundles', gate('store.bundles', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listBundles(actor(req), ws(req))));
  store.post('/bundles', gate('store.bundles', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createBundle(actor(req), ws(req), parse(bundleBody, req.body))));
  store.post('/bundles/:bundleId/publish', gate('store.bundles', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.publishBundle(actor(req), ws(req), id(req, 'bundleId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/appointments']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/appointments', gate('service.appointments', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listAppointments(actor(req), ws(req))));
  service.post('/appointments', gate('service.appointments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createAppointment(actor(req), ws(req), parse(appointmentBody, req.body))));
  service.post('/appointments/:appointmentId/book', gate('service.appointments', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.bookAppointment(actor(req), ws(req), id(req, 'appointmentId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/rework']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/rework', gate('manufacturing.rework', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listRework(actor(req), ws(req))));
  manufacturing.post('/rework', gate('manufacturing.rework', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createRework(actor(req), ws(req), parse(reworkBody, req.body))));
  manufacturing.post('/rework/:reworkId/release', gate('manufacturing.rework', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.releaseRework(actor(req), ws(req), id(req, 'reworkId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/comments']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/comments', gate('insights.comments', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listComments(actor(req), ws(req))));
  insights.post('/comments', gate('insights.comments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createComment(actor(req), ws(req), parse(commentBody, req.body))));
  insights.post('/comments/:commentId/post', gate('insights.comments', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.postComment(actor(req), ws(req), id(req, 'commentId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/decisions']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/decisions', gate('work.decisions', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listDecisions(actor(req), ws(req))));
  work.post('/decisions', gate('work.decisions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createDecision(actor(req), ws(req), parse(decisionBody, req.body))));
  work.post('/decisions/:decisionId/log', gate('work.decisions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.logDecision(actor(req), ws(req), id(req, 'decisionId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/replenishments']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/replenishments', gate('finance.replenishments', AccessLevel.READ), async (req, res) =>
    res.json(await relay.listReplenishments(actor(req), ws(req))));
  finance.post('/replenishments', gate('finance.replenishments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await relay.createReplenishment(actor(req), ws(req), parse(replenishmentBody, req.body))));
  finance.post('/replenishments/:replenishmentId/post', gate('finance.replenishments', AccessLevel.UPDATE), async (req, res) =>
    res.json(await relay.postReplenishment(actor(req), ws(req), id(req, 'replenishmentId'))));

  return {
    relay,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
    ],
  };
}
