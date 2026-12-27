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
  alertBody,
  campaignReportBody,
  conversationBody,
  couponBody,
  drawerBody,
  macroBody,
  queueBody,
  routingBody,
  SuiteUnifyService,
} from '../services/suite-unify.service.js';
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

export function createSuiteUnifyRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { unify: SuiteUnifyService; mounts: readonly { path: string; router: Router }[] } {
  const unify = new SuiteUnifyService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/conversations', '/campaign-reports']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/conversations', gate('crm.communication.history', AccessLevel.READ), async (req, res) =>
    res.json(await unify.listConversations(actor(req), ws(req))));
  crm.post('/conversations', gate('crm.communication.history', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createConversation(actor(req), ws(req), parse(conversationBody, req.body))));
  crm.post('/conversations/:conversationId/log', gate('crm.communication.history', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.logConversation(actor(req), ws(req), id(req, 'conversationId'))));
  crm.get('/campaign-reports', gate('crm.analytics.campaigns', AccessLevel.READ), async (req, res) =>
    res.json(await unify.listCampaignReports(actor(req), ws(req))));
  crm.post('/campaign-reports', gate('crm.analytics.campaigns', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createCampaignReport(actor(req), ws(req), parse(campaignReportBody, req.body))));
  crm.post('/campaign-reports/:reportId/publish', gate('crm.analytics.campaigns', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.publishCampaignReport(actor(req), ws(req), id(req, 'reportId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/queues', '/macros']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/queues', gate('service.queues', AccessLevel.READ), async (req, res) => res.json(await unify.listQueues(actor(req), ws(req))));
  service.post('/queues', gate('service.queues', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createQueue(actor(req), ws(req), parse(queueBody, req.body))));
  service.post('/queues/:queueId/activate', gate('service.queues', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.activateQueue(actor(req), ws(req), id(req, 'queueId'))));
  service.get('/macros', gate('service.macros', AccessLevel.READ), async (req, res) => res.json(await unify.listMacros(actor(req), ws(req))));
  service.post('/macros', gate('service.macros', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createMacro(actor(req), ws(req), parse(macroBody, req.body))));
  service.post('/macros/:macroId/ready', gate('service.macros', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.readyMacro(actor(req), ws(req), id(req, 'macroId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/drawer']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/drawer', gate('pos.drawer', AccessLevel.READ), async (req, res) => res.json(await unify.listDrawers(actor(req), ws(req))));
  pos.post('/drawer', gate('pos.drawer', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createDrawer(actor(req), ws(req), parse(drawerBody, req.body))));
  pos.post('/drawer/:drawerId/close', gate('pos.drawer', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.closeDrawer(actor(req), ws(req), id(req, 'drawerId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/coupons']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/coupons', gate('store.coupons', AccessLevel.READ), async (req, res) => res.json(await unify.listCoupons(actor(req), ws(req))));
  store.post('/coupons', gate('store.coupons', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createCoupon(actor(req), ws(req), parse(couponBody, req.body))));
  store.post('/coupons/:couponId/activate', gate('store.coupons', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.activateCoupon(actor(req), ws(req), id(req, 'couponId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/routings']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/routings', gate('manufacturing.routings', AccessLevel.READ), async (req, res) =>
    res.json(await unify.listRoutings(actor(req), ws(req))));
  manufacturing.post('/routings', gate('manufacturing.routings', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createRouting(actor(req), ws(req), parse(routingBody, req.body))));
  manufacturing.post('/routings/:routingId/activate', gate('manufacturing.routings', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.activateRouting(actor(req), ws(req), id(req, 'routingId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/alerts']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/alerts', gate('insights.alerts', AccessLevel.READ), async (req, res) => res.json(await unify.listAlerts(actor(req), ws(req))));
  insights.post('/alerts', gate('insights.alerts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await unify.createAlert(actor(req), ws(req), parse(alertBody, req.body))));
  insights.post('/alerts/:alertId/close', gate('insights.alerts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await unify.closeAlert(actor(req), ws(req), id(req, 'alertId'))));

  return {
    unify,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
