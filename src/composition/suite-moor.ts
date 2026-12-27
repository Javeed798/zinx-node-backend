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
  advocateBody,
  allowanceBody,
  anomalyBody,
  changeBody,
  checkpointBody,
  debitBody,
  nosaleBody,
  noteBody,
  SuiteMoorService,
} from '../services/suite-moor.service.js';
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

export function createSuiteMoorRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { moor: SuiteMoorService; mounts: readonly { path: string; router: Router }[] } {
  const moor = new SuiteMoorService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/advocates']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/advocates', gate('crm.advocates', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listAdvocates(actor(req), ws(req))));
  crm.post('/advocates', gate('crm.advocates', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createAdvocate(actor(req), ws(req), parse(advocateBody, req.body))));
  crm.post('/advocates/:advocateId/list', gate('crm.advocates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.listAdvocate(actor(req), ws(req), id(req, 'advocateId'))));

  const sales = Router({ mergeParams: true });
  sales.use(owned(['/debits']));
  sales.use(deps.requireAuth.handler);
  sales.use(deps.requireProduct.require('sls').handler);
  sales.get('/debits', gate('sales.debits', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listDebits(actor(req), ws(req))));
  sales.post('/debits', gate('sales.debits', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createDebit(actor(req), ws(req), parse(debitBody, req.body))));
  sales.post('/debits/:debitId/issue', gate('sales.debits', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.issueDebit(actor(req), ws(req), id(req, 'debitId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/changes']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/changes', gate('service.changes', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listChanges(actor(req), ws(req))));
  service.post('/changes', gate('service.changes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createChange(actor(req), ws(req), parse(changeBody, req.body))));
  service.post('/changes/:changeId/approve', gate('service.changes', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.approveChange(actor(req), ws(req), id(req, 'changeId'))));

  const pos = Router({ mergeParams: true });
  pos.use(owned(['/nosales']));
  pos.use(deps.requireAuth.handler);
  pos.use(deps.requireProduct.require('pos').handler);
  pos.get('/nosales', gate('pos.nosales', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listNosales(actor(req), ws(req))));
  pos.post('/nosales', gate('pos.nosales', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createNosale(actor(req), ws(req), parse(nosaleBody, req.body))));
  pos.post('/nosales/:nosaleId/log', gate('pos.nosales', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.logNosale(actor(req), ws(req), id(req, 'nosaleId'))));

  const store = Router({ mergeParams: true });
  store.use(owned(['/notes']));
  store.use(deps.requireAuth.handler);
  store.use(deps.requireProduct.require('shp').handler);
  store.get('/notes', gate('store.notes', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listNotes(actor(req), ws(req))));
  store.post('/notes', gate('store.notes', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createNote(actor(req), ws(req), parse(noteBody, req.body))));
  store.post('/notes/:noteId/attach', gate('store.notes', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.attachNote(actor(req), ws(req), id(req, 'noteId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/allowances']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/allowances', gate('people.allowances', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listAllowances(actor(req), ws(req))));
  people.post('/allowances', gate('people.allowances', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createAllowance(actor(req), ws(req), parse(allowanceBody, req.body))));
  people.post('/allowances/:allowanceId/approve', gate('people.allowances', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.approveAllowance(actor(req), ws(req), id(req, 'allowanceId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/checkpoints']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/checkpoints', gate('work.checkpoints', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listCheckpoints(actor(req), ws(req))));
  work.post('/checkpoints', gate('work.checkpoints', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createCheckpoint(actor(req), ws(req), parse(checkpointBody, req.body))));
  work.post('/checkpoints/:checkpointId/post', gate('work.checkpoints', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.postCheckpoint(actor(req), ws(req), id(req, 'checkpointId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/anomalies']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/anomalies', gate('insights.anomalies', AccessLevel.READ), async (req, res) =>
    res.json(await moor.listAnomalies(actor(req), ws(req))));
  insights.post('/anomalies', gate('insights.anomalies', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await moor.createAnomaly(actor(req), ws(req), parse(anomalyBody, req.body))));
  insights.post('/anomalies/:anomalyId/flag', gate('insights.anomalies', AccessLevel.UPDATE), async (req, res) =>
    res.json(await moor.flagAnomaly(actor(req), ws(req), id(req, 'anomalyId'))));

  return {
    moor,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/sales', router: sales },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/pos', router: pos },
      { path: '/api/v1/workspaces/:workspaceId/store', router: store },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
