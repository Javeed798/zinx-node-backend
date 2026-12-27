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
  accessReviewBody,
  adminLookupBody,
  appAnalyticsBody,
  browserControlBody,
  deviceHealthBody,
  itAlertBody,
  mdmBody,
  observabilityBody,
  siemEventBody,
  SuiteCliffService,
} from '../services/suite-cliff.service.js';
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

export function createSuiteCliffRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { cliff: SuiteCliffService; mounts: readonly { path: string; router: Router }[] } {
  const cliff = new SuiteCliffService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const service = Router({ mergeParams: true });
  service.use(owned(['/mdm', '/browser-controls', '/siem', '/device-health', '/alerts', '/observability']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/mdm', gate('service.mdm', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listMdm(actor(req), ws(req))));
  service.post('/mdm', gate('service.mdm', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createMdm(actor(req), ws(req), parse(mdmBody, req.body))));
  service.post('/mdm/:deviceId/enroll', gate('service.mdm', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.enrollMdm(actor(req), ws(req), id(req, 'deviceId'))));
  service.get('/browser-controls', gate('service.browser-controls', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listBrowserControls(actor(req), ws(req))));
  service.post('/browser-controls', gate('service.browser-controls', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createBrowserControl(actor(req), ws(req), parse(browserControlBody, req.body))));
  service.post('/browser-controls/:controlId/enforce', gate('service.browser-controls', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.enforceBrowserControl(actor(req), ws(req), id(req, 'controlId'))));
  service.get('/siem', gate('service.siem', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listSiemEvents(actor(req), ws(req))));
  service.post('/siem', gate('service.siem', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createSiemEvent(actor(req), ws(req), parse(siemEventBody, req.body))));
  service.post('/siem/:eventId/investigate', gate('service.siem', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.investigateSiemEvent(actor(req), ws(req), id(req, 'eventId'))));
  service.get('/device-health', gate('service.device-health', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listDeviceHealth(actor(req), ws(req))));
  service.post('/device-health', gate('service.device-health', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createDeviceHealth(actor(req), ws(req), parse(deviceHealthBody, req.body))));
  service.post('/device-health/:healthId/review', gate('service.device-health', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.reviewDeviceHealth(actor(req), ws(req), id(req, 'healthId'))));
  service.get('/alerts', gate('service.alerts', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listItAlerts(actor(req), ws(req))));
  service.post('/alerts', gate('service.alerts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createItAlert(actor(req), ws(req), parse(itAlertBody, req.body))));
  service.post('/alerts/:alertId/acknowledge', gate('service.alerts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.acknowledgeItAlert(actor(req), ws(req), id(req, 'alertId'))));
  service.get('/observability', gate('service.observability', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listObservability(actor(req), ws(req))));
  service.post('/observability', gate('service.observability', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createObservability(actor(req), ws(req), parse(observabilityBody, req.body))));
  service.post('/observability/:watchId/monitor', gate('service.observability', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.monitorObservability(actor(req), ws(req), id(req, 'watchId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/admin-lookup']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/admin-lookup', gate('work.admin-lookup', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listAdminLookups(actor(req), ws(req))));
  work.post('/admin-lookup', gate('work.admin-lookup', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createAdminLookup(actor(req), ws(req), parse(adminLookupBody, req.body))));
  work.post('/admin-lookup/:lookupId/resolve', gate('work.admin-lookup', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.resolveAdminLookup(actor(req), ws(req), id(req, 'lookupId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/access-reviews']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/access-reviews', gate('people.access-reviews', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listAccessReviews(actor(req), ws(req))));
  people.post('/access-reviews', gate('people.access-reviews', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createAccessReview(actor(req), ws(req), parse(accessReviewBody, req.body))));
  people.post('/access-reviews/:reviewId/review', gate('people.access-reviews', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.reviewAccessReview(actor(req), ws(req), id(req, 'reviewId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/app-analytics']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/app-analytics', gate('insights.app-analytics', AccessLevel.READ), async (req, res) =>
    res.json(await cliff.listAppAnalytics(actor(req), ws(req))));
  insights.post('/app-analytics', gate('insights.app-analytics', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await cliff.createAppAnalytics(actor(req), ws(req), parse(appAnalyticsBody, req.body))));
  insights.post('/app-analytics/:eventId/track', gate('insights.app-analytics', AccessLevel.UPDATE), async (req, res) =>
    res.json(await cliff.trackAppAnalytics(actor(req), ws(req), id(req, 'eventId'))));

  return {
    cliff,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
