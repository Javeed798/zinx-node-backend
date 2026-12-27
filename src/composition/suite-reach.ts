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
  academyBody,
  incidentBody,
  incidentStatusBody,
  itStatusBody,
  itTicketBody,
  leadChannelBody,
  pdfBody,
  pdfPageBody,
  registerBody,
  statusPageBody,
  SuiteReachService,
  uptimeBody,
  uptimeCheckBody,
  webinarBody,
} from '../services/suite-reach.service.js';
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

export function createSuiteReachRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { reach: SuiteReachService; mounts: readonly { path: string; router: Router }[] } {
  const reach = new SuiteReachService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const work = Router({ mergeParams: true });
  work.use(owned(['/pdf']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/pdf', gate('work.pdf', AccessLevel.READ), async (req, res) => res.json(await reach.listPdfs(actor(req), ws(req))));
  work.post('/pdf', gate('work.pdf', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createPdf(actor(req), ws(req), parse(pdfBody, req.body))));
  work.post('/pdf/:docId/pages', gate('work.pdf', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.addPdfPage(actor(req), ws(req), id(req, 'docId'), parse(pdfPageBody, req.body))));
  work.post('/pdf/:docId/publish', gate('work.pdf', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.publishPdf(actor(req), ws(req), id(req, 'docId'))));

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/webinars', '/academy', '/channels']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/webinars', gate('crm.marketing.webinars', AccessLevel.READ), async (req, res) => res.json(await reach.listWebinars(actor(req), ws(req))));
  crm.post('/webinars', gate('crm.marketing.webinars', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createWebinar(actor(req), ws(req), parse(webinarBody, req.body))));
  crm.post('/webinars/:webinarId/publish', gate('crm.marketing.webinars', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.publishWebinar(actor(req), ws(req), id(req, 'webinarId'))));
  crm.get('/academy', gate('crm.marketing.academy', AccessLevel.READ), async (req, res) => res.json(await reach.listAcademy(actor(req), ws(req))));
  crm.post('/academy', gate('crm.marketing.academy', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createAcademy(actor(req), ws(req), parse(academyBody, req.body))));
  crm.post('/academy/:courseId/publish', gate('crm.marketing.academy', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.publishAcademy(actor(req), ws(req), id(req, 'courseId'))));
  crm.get('/channels', gate('crm.marketing.channels', AccessLevel.READ), async (req, res) => res.json(await reach.listLeadChannels(actor(req), ws(req))));
  crm.post('/channels', gate('crm.marketing.channels', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createLeadChannel(actor(req), ws(req), parse(leadChannelBody, req.body))));
  crm.post('/channels/:channelId/sync', gate('crm.marketing.channels', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.syncLeadChannel(actor(req), ws(req), id(req, 'channelId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/status', '/it', '/uptime']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/status', gate('service.status', AccessLevel.READ), async (req, res) => res.json(await reach.listStatusPages(actor(req), ws(req))));
  service.post('/status', gate('service.status', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createStatusPage(actor(req), ws(req), parse(statusPageBody, req.body))));
  service.post('/status/:pageId/incidents', gate('service.status', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.addIncident(actor(req), ws(req), id(req, 'pageId'), parse(incidentBody, req.body))));
  service.post('/status/incidents/:incidentId/status', gate('service.status', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.setIncidentStatus(actor(req), ws(req), id(req, 'incidentId'), parse(incidentStatusBody, req.body).status)));
  service.post('/status/:pageId/publish', gate('service.status', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.publishStatusPage(actor(req), ws(req), id(req, 'pageId'))));
  service.get('/it', gate('service.it', AccessLevel.READ), async (req, res) => res.json(await reach.listItTickets(actor(req), ws(req))));
  service.post('/it', gate('service.it', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createItTicket(actor(req), ws(req), parse(itTicketBody, req.body))));
  service.post('/it/:ticketId/status', gate('service.it', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.setItTicketStatus(actor(req), ws(req), id(req, 'ticketId'), parse(itStatusBody, req.body).status)));
  service.get('/uptime', gate('service.uptime', AccessLevel.READ), async (req, res) => res.json(await reach.listUptime(actor(req), ws(req))));
  service.post('/uptime', gate('service.uptime', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await reach.createUptime(actor(req), ws(req), parse(uptimeBody, req.body))));
  service.post('/uptime/:monitorId/check', gate('service.uptime', AccessLevel.UPDATE), async (req, res) =>
    res.json(await reach.checkUptime(actor(req), ws(req), id(req, 'monitorId'), parse(uptimeCheckBody, req.body).status)));

  const pub = Router();
  pub.get('/pdf/:workspaceId/:slug', async (req, res) =>
    res.json(await reach.publicPdf(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/webinar/:workspaceId/:slug', async (req, res) =>
    res.json(await reach.publicWebinar(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.post('/webinar/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await reach.registerWebinar(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(registerBody, req.body))));
  pub.get('/academy/:workspaceId/:slug', async (req, res) =>
    res.json(await reach.publicAcademy(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.post('/academy/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await reach.enrollAcademy(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(registerBody, req.body))));
  pub.get('/status/:workspaceId/:slug', async (req, res) =>
    res.json(await reach.publicStatus(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));

  return {
    reach,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
