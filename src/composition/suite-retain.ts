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
  attributionBody,
  audienceBody,
  churnBody,
  proposalBody,
  proposalStatusBody,
  renewalBody,
  SuiteRetainService,
} from '../services/suite-retain.service.js';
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

export function createSuiteRetainRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { retain: SuiteRetainService; mounts: readonly { path: string; router: Router }[] } {
  const retain = new SuiteRetainService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/audiences', '/attribution', '/proposals', '/renewals', '/churn']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/audiences', gate('crm.marketing.audiences', AccessLevel.READ), async (req, res) => res.json(await retain.listAudiences(actor(req), ws(req))));
  crm.post('/audiences', gate('crm.marketing.audiences', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await retain.createAudience(actor(req), ws(req), parse(audienceBody, req.body))));
  crm.get('/attribution', gate('crm.marketing.attribution', AccessLevel.READ), async (req, res) => res.json(await retain.listAttributions(actor(req), ws(req))));
  crm.post('/attribution', gate('crm.marketing.attribution', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await retain.createAttribution(actor(req), ws(req), parse(attributionBody, req.body))));
  crm.post('/attribution/:attributionId/won', gate('crm.marketing.attribution', AccessLevel.UPDATE), async (req, res) =>
    res.json(await retain.winAttribution(actor(req), ws(req), id(req, 'attributionId'))));
  crm.get('/proposals', gate('crm.revenue.proposals', AccessLevel.READ), async (req, res) => res.json(await retain.listProposals(actor(req), ws(req))));
  crm.post('/proposals', gate('crm.revenue.proposals', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await retain.createProposal(actor(req), ws(req), parse(proposalBody, req.body))));
  crm.post('/proposals/:proposalId/status', gate('crm.revenue.proposals', AccessLevel.UPDATE), async (req, res) =>
    res.json(await retain.setProposalStatus(actor(req), ws(req), id(req, 'proposalId'), parse(proposalStatusBody, req.body).status)));
  crm.get('/renewals', gate('crm.success.renewals', AccessLevel.READ), async (req, res) => res.json(await retain.listRenewals(actor(req), ws(req))));
  crm.post('/renewals', gate('crm.success.renewals', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await retain.createRenewal(actor(req), ws(req), parse(renewalBody, req.body))));
  crm.post('/renewals/:renewalId/renew', gate('crm.success.renewals', AccessLevel.UPDATE), async (req, res) =>
    res.json(await retain.renew(actor(req), ws(req), id(req, 'renewalId'))));
  crm.get('/churn', gate('crm.success.churn', AccessLevel.READ), async (req, res) => res.json(await retain.listChurn(actor(req), ws(req))));
  crm.post('/churn', gate('crm.success.churn', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await retain.createChurn(actor(req), ws(req), parse(churnBody, req.body))));
  crm.post('/churn/:riskId/save', gate('crm.success.churn', AccessLevel.UPDATE), async (req, res) =>
    res.json(await retain.saveChurn(actor(req), ws(req), id(req, 'riskId'))));

  return {
    retain,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
