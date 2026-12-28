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
  legalContractBody,
  SuiteChannelsService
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
  crm.use(owned(['/legal-contracts']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/legal-contracts', gate('crm.revenue.contracts', AccessLevel.READ), async (req, res) =>
    res.json(await suite.listContracts(actor(req), ws(req))));
  crm.post('/legal-contracts', gate('crm.revenue.contracts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await suite.createContract(actor(req), ws(req), parse(legalContractBody, req.body))));
  crm.post('/legal-contracts/:contractId/:status', gate('crm.revenue.contracts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await suite.setContractStatus(actor(req), ws(req), id(req, 'contractId'), String(req.params.status ?? ''))));

  return {
    suite,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
