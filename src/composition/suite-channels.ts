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
  assessmentBody,
  assistBody,
  attemptBody,
  callBody,
  callPatch,
  eventBody,
  eventRegisterBody,
  legalContractBody,
  mailBody,
  meterBody,
  roomBody,
  socialChannelBody,
  socialPostBody,
  staffingBody,
  SuiteChannelsService,
  tableBody,
  tableRowBody,
  usageBody,
} from '../services/suite-channels.service.js';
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

export function createSuiteChannelRouters(deps: {
  orm: DataSource;
  logger: Logger;
  frontendUrl: string;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { suite: SuiteChannelsService; mounts: readonly { path: string; router: Router }[] } {
  const suite = new SuiteChannelsService(new OrmUnitOfWork(deps.orm, deps.logger), deps.frontendUrl);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/social', '/events', '/page-analytics', '/legal-contracts']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/social', gate('crm.marketing.social', AccessLevel.READ), async (req, res) => res.json(await suite.listChannels(actor(req), ws(req))));
  crm.post('/social/channels', gate('crm.marketing.social', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createChannel(actor(req), ws(req), parse(socialChannelBody, req.body))));
  crm.post('/social/posts', gate('crm.marketing.social', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createPost(actor(req), ws(req), parse(socialPostBody, req.body))));
  crm.post('/social/posts/:postId/publish', gate('crm.marketing.social', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.publishPost(actor(req), ws(req), id(req, 'postId'))));
  crm.get('/events', gate('crm.marketing.events', AccessLevel.READ), async (req, res) => res.json(await suite.listEvents(actor(req), ws(req))));
  crm.post('/events', gate('crm.marketing.events', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createEvent(actor(req), ws(req), parse(eventBody, req.body))));
  crm.post('/events/:eventId/publish', gate('crm.marketing.events', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.publishEvent(actor(req), ws(req), id(req, 'eventId'), true)));
  crm.post('/events/:eventId/unpublish', gate('crm.marketing.events', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.publishEvent(actor(req), ws(req), id(req, 'eventId'), false)));
  crm.get('/page-analytics', gate('crm.marketing.analytics', AccessLevel.READ), async (req, res) =>
    res.json(await suite.pageAnalytics(actor(req), ws(req))));
  crm.get('/legal-contracts', gate('crm.revenue.contracts', AccessLevel.READ), async (req, res) =>
    res.json(await suite.listContracts(actor(req), ws(req))));
  crm.post('/legal-contracts', gate('crm.revenue.contracts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createContract(actor(req), ws(req), parse(legalContractBody, req.body))));
  crm.post('/legal-contracts/:contractId/:status', gate('crm.revenue.contracts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.setContractStatus(actor(req), ws(req), id(req, 'contractId'), String(req.params.status ?? ''))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/mailbox', '/rooms', '/tables']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/mailbox', gate('work.mailbox', AccessLevel.READ), async (req, res) =>
    res.json(await suite.listMail(actor(req), ws(req), typeof req.query.folder === 'string' ? req.query.folder : 'inbox')));
  work.post('/mailbox', gate('work.mailbox', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.sendMail(actor(req), ws(req), parse(mailBody, req.body))));
  work.post('/mailbox/:messageId/read', gate('work.mailbox', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.markMailRead(actor(req), ws(req), id(req, 'messageId'))));
  work.get('/rooms', gate('work.rooms', AccessLevel.READ), async (req, res) => res.json(await suite.listRooms(actor(req), ws(req))));
  work.post('/rooms', gate('work.rooms', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createRoom(actor(req), ws(req), parse(roomBody, req.body))));
  work.get('/tables', gate('work.tables', AccessLevel.READ), async (req, res) => res.json(await suite.listTables(actor(req), ws(req))));
  work.post('/tables', gate('work.tables', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createTable(actor(req), ws(req), parse(tableBody, req.body))));
  work.get('/tables/:tableId', gate('work.tables', AccessLevel.READ), async (req, res) =>
    res.json(await suite.tableDetail(actor(req), ws(req), id(req, 'tableId'))));
  work.post('/tables/:tableId/rows', gate('work.tables', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.addTableRow(actor(req), ws(req), id(req, 'tableId'), parse(tableRowBody, req.body))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/calls', '/assist']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/calls', gate('service.voice', AccessLevel.READ), async (req, res) => res.json(await suite.listCalls(actor(req), ws(req))));
  service.post('/calls', gate('service.voice', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createCall(actor(req), ws(req), parse(callBody, req.body))));
  service.patch('/calls/:callId', gate('service.voice', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.updateCall(actor(req), ws(req), id(req, 'callId'), parse(callPatch, req.body))));
  service.get('/assist', gate('service.assist', AccessLevel.READ), async (req, res) => res.json(await suite.listAssist(actor(req), ws(req))));
  service.post('/assist', gate('service.assist', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createAssist(actor(req), ws(req), parse(assistBody, req.body))));
  service.post('/assist/:sessionId/:status', gate('service.assist', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.setAssistStatus(actor(req), ws(req), id(req, 'sessionId'), String(req.params.status ?? ''))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/learning-assessments', '/certificates', '/staffing']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/learning-assessments', gate('people.learning-assessments', AccessLevel.READ), async (req, res) =>
    res.json(await suite.listAssessments(actor(req), ws(req))));
  people.post('/learning-assessments', gate('people.learning-assessments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createAssessment(actor(req), ws(req), parse(assessmentBody, req.body))));
  people.post('/learning-assessments/:assessmentId/attempts', gate('people.learning-assessments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.submitAttempt(actor(req), ws(req), id(req, 'assessmentId'), parse(attemptBody, req.body))));
  people.get('/certificates', gate('people.learning-certificates', AccessLevel.READ), async (req, res) =>
    res.json(await suite.listCertificates(actor(req), ws(req))));
  people.get('/staffing', gate('people.staffing', AccessLevel.READ), async (req, res) => res.json(await suite.listStaffing(actor(req), ws(req))));
  people.post('/staffing', gate('people.staffing', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createStaffing(actor(req), ws(req), parse(staffingBody, req.body))));
  people.post('/staffing/:placementId/:status', gate('people.staffing', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.setStaffingStatus(actor(req), ws(req), id(req, 'placementId'), String(req.params.status ?? ''))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/usage']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/usage', gate('sales.usage', AccessLevel.READ), async (req, res) => res.json(await suite.listMeters(actor(req), ws(req))));
  sales.post('/usage', gate('sales.usage', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createMeter(actor(req), ws(req), parse(meterBody, req.body))));
  sales.post('/usage/:meterId/records', gate('sales.usage', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.recordUsage(actor(req), ws(req), id(req, 'meterId'), parse(usageBody, req.body))));
  sales.post('/usage/:meterId/bill', gate('sales.usage', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.billUsage(actor(req), ws(req), id(req, 'meterId'))));

  const pub = Router();
  pub.get('/events/:workspaceId/:slug', async (req, res) =>
    res.json(await suite.publicEvent(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.post('/events/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await suite.registerEvent(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(eventRegisterBody, req.body))));
  pub.post('/pages/:workspaceId/:slug/hit', async (req, res) =>
    res.status(201).json(await suite.recordPageHit(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), typeof req.body?.referrer === 'string' ? req.body.referrer : null)));
  pub.get('/rooms/:token', async (req, res) => res.json(await suite.publicRoom(String(req.params.token ?? ''))));
  pub.get('/assist/:code', async (req, res) => res.json(await suite.publicAssist(String(req.params.code ?? ''))));
  pub.get('/certificates/:code', async (req, res) => res.json(await suite.publicCertificate(String(req.params.code ?? ''))));

  return {
    suite,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
