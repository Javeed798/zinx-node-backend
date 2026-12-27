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
  callbackBody,
  claimBody,
  compBody,
  discrepancyBody,
  faiBody,
  feeBody,
  questionBody,
  SuiteCrestService,
  testimonialBody,
} from '../services/suite-crest.service.js';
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

export function createSuiteCrestRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { crest: SuiteCrestService; mounts: readonly { path: string; router: Router }[] } {
  const crest = new SuiteCrestService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/testimonials']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/testimonials', gate('crm.testimonials', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listTestimonials(actor(req), ws(req))));
  crm.post('/testimonials', gate('crm.testimonials', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createTestimonial(actor(req), ws(req), parse(testimonialBody, req.body))));
  crm.post('/testimonials/:testimonialId/publish', gate('crm.testimonials', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.publishTestimonial(actor(req), ws(req), id(req, 'testimonialId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/claims']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/claims', gate('sales.claims', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listClaims(actor(req), ws(req))));
  sales.post('/claims', gate('sales.claims', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createClaim(actor(req), ws(req), parse(claimBody, req.body))));
  sales.post('/claims/:claimId/file', gate('sales.claims', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.fileClaim(actor(req), ws(req), id(req, 'claimId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/callbacks']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/callbacks', gate('service.callbacks', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listCallbacks(actor(req), ws(req))));
  service.post('/callbacks', gate('service.callbacks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createCallback(actor(req), ws(req), parse(callbackBody, req.body))));
  service.post('/callbacks/:callbackId/schedule', gate('service.callbacks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.scheduleCallback(actor(req), ws(req), id(req, 'callbackId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/comps']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/comps', gate('pos.comps', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listComps(actor(req), ws(req))));
  pos.post('/comps', gate('pos.comps', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createComp(actor(req), ws(req), parse(compBody, req.body))));
  pos.post('/comps/:compId/comp', gate('pos.comps', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.compReceipt(actor(req), ws(req), id(req, 'compId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/questions']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/questions', gate('store.questions', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listQuestions(actor(req), ws(req))));
  store.post('/questions', gate('store.questions', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createQuestion(actor(req), ws(req), parse(questionBody, req.body))));
  store.post('/questions/:questionId/answer', gate('store.questions', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.answerQuestion(actor(req), ws(req), id(req, 'questionId'))));

  const supply = Router({ mergeParams: true });
  supply.use(owned(['/discrepancies']));
  supply.use(deps.requireAuth.handler);
  supply.use(deps.requireProduct.require('scm').handler);
  supply.get('/discrepancies', gate('supply.discrepancies', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listDiscrepancies(actor(req), ws(req))));
  supply.post('/discrepancies', gate('supply.discrepancies', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createDiscrepancy(actor(req), ws(req), parse(discrepancyBody, req.body))));
  supply.post('/discrepancies/:discrepancyId/log', gate('supply.discrepancies', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.logDiscrepancy(actor(req), ws(req), id(req, 'discrepancyId'))));

  const manufacturing = Router({ mergeParams: true });
  manufacturing.use(owned(['/fai']));
  manufacturing.use(deps.requireAuth.handler);
  manufacturing.use(deps.requireProduct.require('mfg').handler);
  manufacturing.get('/fai', gate('manufacturing.fai', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listFai(actor(req), ws(req))));
  manufacturing.post('/fai', gate('manufacturing.fai', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createFai(actor(req), ws(req), parse(faiBody, req.body))));
  manufacturing.post('/fai/:faiId/approve', gate('manufacturing.fai', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.approveFai(actor(req), ws(req), id(req, 'faiId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/fees']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/fees', gate('finance.fees', AccessLevel.READ), async (req, res) =>
    res.json(await crest.listFees(actor(req), ws(req))));
  finance.post('/fees', gate('finance.fees', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await crest.createFee(actor(req), ws(req), parse(feeBody, req.body))));
  finance.post('/fees/:feeId/post', gate('finance.fees', AccessLevel.UPDATE), async (req, res) =>
    res.json(await crest.postFee(actor(req), ws(req), id(req, 'feeId'))));

  return {
    crest,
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
