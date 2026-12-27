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
  changeoverBody,
  committeeBody,
  consignmentBody,
  dropBody,
  problemBody,
  proformaBody,
  SuiteValeService,
  wrapBody,
  writeoffBody,
} from '../services/suite-vale.service.js';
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

export function createSuiteValeRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { vale: SuiteValeService; mounts: readonly { path: string; router: Router }[] } {
  const vale = new SuiteValeService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/committee']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/committee', gate('crm.committee', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listCommittee(actor(req), ws(req))));
  crm.post('/committee', gate('crm.committee', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createCommittee(actor(req), ws(req), parse(committeeBody, req.body))));
  crm.post('/committee/:memberId/confirm', gate('crm.committee', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.confirmCommittee(actor(req), ws(req), id(req, 'memberId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/proformas']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/proformas', gate('sales.proformas', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listProformas(actor(req), ws(req))));
  sales.post('/proformas', gate('sales.proformas', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createProforma(actor(req), ws(req), parse(proformaBody, req.body))));
  sales.post('/proformas/:proformaId/issue', gate('sales.proformas', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.issueProforma(actor(req), ws(req), id(req, 'proformaId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/problems']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/problems', gate('service.problems', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listProblems(actor(req), ws(req))));
  service.post('/problems', gate('service.problems', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createProblem(actor(req), ws(req), parse(problemBody, req.body))));
  service.post('/problems/:problemId/resolve', gate('service.problems', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.resolveProblem(actor(req), ws(req), id(req, 'problemId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/drops']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/drops', gate('pos.drops', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listDrops(actor(req), ws(req))));
  pos.post('/drops', gate('pos.drops', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createDrop(actor(req), ws(req), parse(dropBody, req.body))));
  pos.post('/drops/:dropId/post', gate('pos.drops', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.postDrop(actor(req), ws(req), id(req, 'dropId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/wraps']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/wraps', gate('store.wraps', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listWraps(actor(req), ws(req))));
  store.post('/wraps', gate('store.wraps', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createWrap(actor(req), ws(req), parse(wrapBody, req.body))));
  store.post('/wraps/:wrapId/wrap', gate('store.wraps', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.wrapOrder(actor(req), ws(req), id(req, 'wrapId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/consignments']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/consignments', gate('supply.consignments', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listConsignments(actor(req), ws(req))));
  supply.post('/consignments', gate('supply.consignments', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createConsignment(actor(req), ws(req), parse(consignmentBody, req.body))));
  supply.post('/consignments/:consignmentId/receive', gate('supply.consignments', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.receiveConsignment(actor(req), ws(req), id(req, 'consignmentId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/changeovers']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/changeovers', gate('manufacturing.changeovers', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listChangeovers(actor(req), ws(req))));
  manufacturing.post('/changeovers', gate('manufacturing.changeovers', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createChangeover(actor(req), ws(req), parse(changeoverBody, req.body))));
  manufacturing.post('/changeovers/:changeoverId/complete', gate('manufacturing.changeovers', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.completeChangeover(actor(req), ws(req), id(req, 'changeoverId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/writeoffs']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/writeoffs', gate('finance.writeoffs', AccessLevel.READ), async (req, res) =>
    res.json(await vale.listWriteoffs(actor(req), ws(req))));
  finance.post('/writeoffs', gate('finance.writeoffs', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await vale.createWriteoff(actor(req), ws(req), parse(writeoffBody, req.body))));
  finance.post('/writeoffs/:writeoffId/post', gate('finance.writeoffs', AccessLevel.UPDATE), async (req, res) =>
    res.json(await vale.postWriteoff(actor(req), ws(req), id(req, 'writeoffId'))));

  return {
    vale,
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
