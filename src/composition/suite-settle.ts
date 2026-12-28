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
  categoryBody,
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
  crm.use(owned(['/call-logs', '/scoring', '/categories']));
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

  return {
    settle,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
