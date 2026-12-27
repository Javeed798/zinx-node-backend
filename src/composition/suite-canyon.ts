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
  academicBody,
  connectionBody,
  domainRegistrationBody,
  formationBody,
  formulaBody,
  mailArchiveBody,
  messagingBody,
  secureCodingBody,
  SuiteCanyonService,
} from '../services/suite-canyon.service.js';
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

export function createSuiteCanyonRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { canyon: SuiteCanyonService; mounts: readonly { path: string; router: Router }[] } {
  const canyon = new SuiteCanyonService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/domain-registrations', '/connections']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/domain-registrations', gate('crm.domain-registrations', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listDomainRegistrations(actor(req), ws(req))));
  crm.post('/domain-registrations', gate('crm.domain-registrations', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createDomainRegistration(actor(req), ws(req), parse(domainRegistrationBody, req.body))));
  crm.post('/domain-registrations/:registrationId/register', gate('crm.domain-registrations', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.registerDomain(actor(req), ws(req), id(req, 'registrationId'))));
  crm.get('/connections', gate('crm.connections', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listConnections(actor(req), ws(req))));
  crm.post('/connections', gate('crm.connections', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createConnection(actor(req), ws(req), parse(connectionBody, req.body))));
  crm.post('/connections/:connectionId/connect', gate('crm.connections', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.connectContact(actor(req), ws(req), id(req, 'connectionId'))));

  const work = Router({ mergeParams: true });
  work.use(owned(['/formulas', '/messaging', '/mail-archive']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/formulas', gate('work.formulas', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listFormulas(actor(req), ws(req))));
  work.post('/formulas', gate('work.formulas', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createFormula(actor(req), ws(req), parse(formulaBody, req.body))));
  work.post('/formulas/:formulaId/save', gate('work.formulas', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.saveFormula(actor(req), ws(req), id(req, 'formulaId'))));
  work.get('/messaging', gate('work.messaging', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listMessaging(actor(req), ws(req))));
  work.post('/messaging', gate('work.messaging', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createMessaging(actor(req), ws(req), parse(messagingBody, req.body))));
  work.post('/messaging/:messageId/queue', gate('work.messaging', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.queueMessaging(actor(req), ws(req), id(req, 'messageId'))));
  work.get('/mail-archive', gate('work.mail-archive', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listMailArchive(actor(req), ws(req))));
  work.post('/mail-archive', gate('work.mail-archive', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createMailArchive(actor(req), ws(req), parse(mailArchiveBody, req.body))));
  work.post('/mail-archive/:archiveId/archive', gate('work.mail-archive', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.archiveMailbox(actor(req), ws(req), id(req, 'archiveId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/secure-coding', '/academic']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/secure-coding', gate('people.secure-coding', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listSecureCoding(actor(req), ws(req))));
  people.post('/secure-coding', gate('people.secure-coding', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createSecureCoding(actor(req), ws(req), parse(secureCodingBody, req.body))));
  people.post('/secure-coding/:courseId/assign', gate('people.secure-coding', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.assignSecureCoding(actor(req), ws(req), id(req, 'courseId'))));
  people.get('/academic', gate('people.academic', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listAcademic(actor(req), ws(req))));
  people.post('/academic', gate('people.academic', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createAcademic(actor(req), ws(req), parse(academicBody, req.body))));
  people.post('/academic/:courseId/enroll', gate('people.academic', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.enrollAcademic(actor(req), ws(req), id(req, 'courseId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/formation']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/formation', gate('finance.formation', AccessLevel.READ), async (req, res) =>
    res.json(await canyon.listFormation(actor(req), ws(req))));
  finance.post('/formation', gate('finance.formation', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await canyon.createFormation(actor(req), ws(req), parse(formationBody, req.body))));
  finance.post('/formation/:formationId/file', gate('finance.formation', AccessLevel.UPDATE), async (req, res) =>
    res.json(await canyon.fileFormation(actor(req), ws(req), id(req, 'formationId'))));

  return {
    canyon,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
    ],
  };
}
