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
  callLogBody,
  cannedBody,
  categoryBody,
  cohortBody,
  estimateBody,
  helpArticleBody,
  hoursBody,
  scoringBody,
  SuiteSettleService,
} from '../services/suite-settle.service.js';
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

export function createSuiteSettleRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { settle: SuiteSettleService; mounts: readonly { path: string; router: Router }[] } {
  const settle = new SuiteSettleService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/call-logs', '/scoring', '/categories', '/help-articles']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/call-logs', gate('crm.communication.call-logs', AccessLevel.READ), async (req, res) => res.json(await settle.listCallLogs(actor(req), ws(req))));
  crm.post('/call-logs', gate('crm.communication.call-logs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createCallLog(actor(req), ws(req), parse(callLogBody, req.body))));
  crm.post('/call-logs/:callId/follow', gate('crm.communication.call-logs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.followCallLog(actor(req), ws(req), id(req, 'callId'))));
  crm.get('/scoring', gate('crm.settings.scoring', AccessLevel.READ), async (req, res) => res.json(await settle.listScoring(actor(req), ws(req))));
  crm.post('/scoring', gate('crm.settings.scoring', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createScoring(actor(req), ws(req), parse(scoringBody, req.body))));
  crm.post('/scoring/:ruleId/activate', gate('crm.settings.scoring', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.activateScoring(actor(req), ws(req), id(req, 'ruleId'))));
  crm.get('/categories', gate('crm.products.categories', AccessLevel.READ), async (req, res) => res.json(await settle.listCategories(actor(req), ws(req))));
  crm.post('/categories', gate('crm.products.categories', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createCategory(actor(req), ws(req), parse(categoryBody, req.body))));
  crm.post('/categories/:categoryId/archive', gate('crm.products.categories', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.archiveCategory(actor(req), ws(req), id(req, 'categoryId'))));
  crm.get('/help-articles', gate('crm.help-center', AccessLevel.READ), async (req, res) => res.json(await settle.listHelpArticles(actor(req), ws(req))));
  crm.post('/help-articles', gate('crm.help-center', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createHelpArticle(actor(req), ws(req), parse(helpArticleBody, req.body))));
  crm.post('/help-articles/:articleId/publish', gate('crm.help-center', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.publishHelpArticle(actor(req), ws(req), id(req, 'articleId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/canned', '/hours']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/canned', gate('service.canned', AccessLevel.READ), async (req, res) => res.json(await settle.listCanned(actor(req), ws(req))));
  service.post('/canned', gate('service.canned', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createCanned(actor(req), ws(req), parse(cannedBody, req.body))));
  service.post('/canned/:replyId/ready', gate('service.canned', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.readyCanned(actor(req), ws(req), id(req, 'replyId'))));
  service.get('/hours', gate('service.hours', AccessLevel.READ), async (req, res) => res.json(await settle.listHours(actor(req), ws(req))));
  service.post('/hours', gate('service.hours', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createHours(actor(req), ws(req), parse(hoursBody, req.body))));
  service.post('/hours/:hoursId/activate', gate('service.hours', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.activateHours(actor(req), ws(req), id(req, 'hoursId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/estimates']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/estimates', gate('finance.estimates', AccessLevel.READ), async (req, res) => res.json(await settle.listEstimates(actor(req), ws(req))));
  finance.post('/estimates', gate('finance.estimates', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createEstimate(actor(req), ws(req), parse(estimateBody, req.body))));
  finance.post('/estimates/:estimateId/send', gate('finance.estimates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.sendEstimate(actor(req), ws(req), id(req, 'estimateId'))));
  finance.post('/estimates/:estimateId/accept', gate('finance.estimates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.acceptEstimate(actor(req), ws(req), id(req, 'estimateId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/cohorts']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/cohorts', gate('insights.cohorts', AccessLevel.READ), async (req, res) => res.json(await settle.listCohorts(actor(req), ws(req))));
  insights.post('/cohorts', gate('insights.cohorts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await settle.createCohort(actor(req), ws(req), parse(cohortBody, req.body))));
  insights.post('/cohorts/:cohortId/close', gate('insights.cohorts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await settle.closeCohort(actor(req), ws(req), id(req, 'cohortId'))));

  return {
    settle,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
