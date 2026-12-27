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
  andonBody,
  caseStudyBody,
  creditBody,
  exchangeBody,
  inboundQcBody,
  incidentBody,
  podBody,
  refundBody,
  SuiteDuneService,
} from '../services/suite-dune.service.js';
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

export function createSuiteDuneRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { dune: SuiteDuneService; mounts: readonly { path: string; router: Router }[] } {
  const dune = new SuiteDuneService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/case-studies']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/case-studies', gate('crm.case-studies', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listCaseStudies(actor(req), ws(req))));
  crm.post('/case-studies', gate('crm.case-studies', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createCaseStudy(actor(req), ws(req), parse(caseStudyBody, req.body))));
  crm.post('/case-studies/:studyId/publish', gate('crm.case-studies', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.publishCaseStudy(actor(req), ws(req), id(req, 'studyId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/pods']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/pods', gate('sales.pods', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listPods(actor(req), ws(req))));
  sales.post('/pods', gate('sales.pods', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createPod(actor(req), ws(req), parse(podBody, req.body))));
  sales.post('/pods/:podId/sign', gate('sales.pods', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.signPod(actor(req), ws(req), id(req, 'podId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/incidents']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/incidents', gate('service.incidents', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listIncidents(actor(req), ws(req))));
  service.post('/incidents', gate('service.incidents', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createIncident(actor(req), ws(req), parse(incidentBody, req.body))));
  service.post('/incidents/:incidentId/open', gate('service.incidents', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.openIncident(actor(req), ws(req), id(req, 'incidentId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/exchanges']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/exchanges', gate('pos.exchanges', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listExchanges(actor(req), ws(req))));
  pos.post('/exchanges', gate('pos.exchanges', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createExchange(actor(req), ws(req), parse(exchangeBody, req.body))));
  pos.post('/exchanges/:exchangeId/exchange', gate('pos.exchanges', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.exchangeReceipt(actor(req), ws(req), id(req, 'exchangeId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/credit']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/credit', gate('store.credit', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listCredits(actor(req), ws(req))));
  store.post('/credit', gate('store.credit', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createCredit(actor(req), ws(req), parse(creditBody, req.body))));
  store.post('/credit/:creditId/issue', gate('store.credit', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.issueCredit(actor(req), ws(req), id(req, 'creditId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/inbound-qc']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/inbound-qc', gate('supply.inbound-qc', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listInboundQc(actor(req), ws(req))));
  supply.post('/inbound-qc', gate('supply.inbound-qc', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createInboundQc(actor(req), ws(req), parse(inboundQcBody, req.body))));
  supply.post('/inbound-qc/:qcId/pass', gate('supply.inbound-qc', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.passInboundQc(actor(req), ws(req), id(req, 'qcId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/andon']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/andon', gate('manufacturing.andon', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listAndons(actor(req), ws(req))));
  manufacturing.post('/andon', gate('manufacturing.andon', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createAndon(actor(req), ws(req), parse(andonBody, req.body))));
  manufacturing.post('/andon/:andonId/raise', gate('manufacturing.andon', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.raiseAndon(actor(req), ws(req), id(req, 'andonId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/refunds']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/refunds', gate('finance.refunds', AccessLevel.READ), async (req, res) =>
    res.json(await dune.listRefunds(actor(req), ws(req))));
  finance.post('/refunds', gate('finance.refunds', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await dune.createRefund(actor(req), ws(req), parse(refundBody, req.body))));
  finance.post('/refunds/:refundId/refund', gate('finance.refunds', AccessLevel.UPDATE), async (req, res) =>
    res.json(await dune.refundPayment(actor(req), ws(req), id(req, 'refundId'))));

  return {
    dune,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/supply', router: supply },
      { path: '/api/v1/workspaces/:workspaceId/manufacturing', router: manufacturing },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
    ],
  };
}
