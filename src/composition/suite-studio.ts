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
  appBody,
  appFieldBody,
  appSubmitBody,
  caseBody,
  mailBody,
  mailStatusBody,
  pageBody,
  prepBody,
  processBody,
  qualityBody,
  rotationBody,
  smsBody,
  smsStatusBody,
  stageBody,
  SuiteStudioService,
} from '../services/suite-studio.service.js';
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

export function createSuiteStudioRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { studio: SuiteStudioService; mounts: readonly { path: string; router: Router }[] } {
  const studio = new SuiteStudioService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const work = Router({ mergeParams: true });
  work.use(owned(['/apps', '/mail-delivery']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/apps', gate('work.apps', AccessLevel.READ), async (req, res) => res.json(await studio.listApps(actor(req), ws(req))));
  work.post('/apps', gate('work.apps', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createApp(actor(req), ws(req), parse(appBody, req.body))));
  work.post('/apps/:appId/fields', gate('work.apps', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.addAppField(actor(req), ws(req), id(req, 'appId'), parse(appFieldBody, req.body))));
  work.post('/apps/:appId/publish', gate('work.apps', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.publishApp(actor(req), ws(req), id(req, 'appId'))));
  work.get('/mail-delivery', gate('work.mail-delivery', AccessLevel.READ), async (req, res) => res.json(await studio.listMail(actor(req), ws(req))));
  work.post('/mail-delivery', gate('work.mail-delivery', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createMail(actor(req), ws(req), parse(mailBody, req.body))));
  work.post('/mail-delivery/:mailId/status', gate('work.mail-delivery', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.setMailStatus(actor(req), ws(req), id(req, 'mailId'), parse(mailStatusBody, req.body).status)));

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/sms']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/sms', gate('crm.marketing.sms', AccessLevel.READ), async (req, res) => res.json(await studio.listSms(actor(req), ws(req))));
  crm.post('/sms', gate('crm.marketing.sms', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createSms(actor(req), ws(req), parse(smsBody, req.body))));
  crm.post('/sms/:smsId/status', gate('crm.marketing.sms', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.setSmsStatus(actor(req), ws(req), id(req, 'smsId'), parse(smsStatusBody, req.body).status)));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/prep']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/prep', gate('insights.prep', AccessLevel.READ), async (req, res) => res.json(await studio.listPrep(actor(req), ws(req))));
  insights.post('/prep', gate('insights.prep', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createPrep(actor(req), ws(req), parse(prepBody, req.body))));
  insights.post('/prep/:jobId/run', gate('insights.prep', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.runPrep(actor(req), ws(req), id(req, 'jobId'))));

  const automations = Router({ mergeParams: true });
  automations.use(owned(['/processes']));
  automations.use(deps.requireAuth.handler);
  automations.use(deps.requireProduct.require('aut').handler);
  automations.get('/processes', gate('automations.processes', AccessLevel.READ), async (req, res) =>
    res.json(await studio.listProcesses(actor(req), ws(req))));
  automations.post('/processes', gate('automations.processes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createProcess(actor(req), ws(req), parse(processBody, req.body))));
  automations.post('/processes/:processId/stages', gate('automations.processes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.addStage(actor(req), ws(req), id(req, 'processId'), parse(stageBody, req.body))));
  automations.post('/processes/:processId/cases', gate('automations.processes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.startCase(actor(req), ws(req), id(req, 'processId'), parse(caseBody, req.body))));
  automations.post('/processes/cases/:caseId/advance', gate('automations.processes', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.advanceCase(actor(req), ws(req), id(req, 'caseId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/oncall', '/quality']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/oncall', gate('service.oncall', AccessLevel.READ), async (req, res) => res.json(await studio.listOncall(actor(req), ws(req))));
  service.post('/oncall', gate('service.oncall', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createRotation(actor(req), ws(req), parse(rotationBody, req.body))));
  service.post('/oncall/:rotationId/pages', gate('service.oncall', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.addPage(actor(req), ws(req), id(req, 'rotationId'), parse(pageBody, req.body))));
  service.post('/oncall/pages/:pageId/ack', gate('service.oncall', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.ackPage(actor(req), ws(req), id(req, 'pageId'))));
  service.get('/quality', gate('service.quality', AccessLevel.READ), async (req, res) => res.json(await studio.listQuality(actor(req), ws(req))));
  service.post('/quality', gate('service.quality', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await studio.createQuality(actor(req), ws(req), parse(qualityBody, req.body))));
  service.post('/quality/:reviewId/close', gate('service.quality', AccessLevel.UPDATE), async (req, res) =>
    res.json(await studio.closeQuality(actor(req), ws(req), id(req, 'reviewId'))));

  const pub = Router();
  pub.get('/apps/:workspaceId/:slug', async (req, res) =>
    res.json(await studio.publicApp(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.post('/apps/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await studio.submitApp(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(appSubmitBody, req.body))));

  return {
    studio,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
      { path: '/api/v1/workspaces/:workspaceId/automations', router: automations },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/public/suite', router: pub },
    ],
  };
}
