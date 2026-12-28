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
  campaignReportBody,
  conversationBody,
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

  return {
    unify,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
