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
  customFieldBody,
  emailLogBody,
  savedReportBody,
  schedulerBody,
  SuiteAdvanceService,
} from '../services/suite-advance.service.js';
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

export function createSuiteAdvanceRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { advance: SuiteAdvanceService; mounts: readonly { path: string; router: Router }[] } {
  const advance = new SuiteAdvanceService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/fields', '/emails', '/scheduler', '/saved-reports']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/fields', gate('crm.settings.fields', AccessLevel.READ), async (req, res) => res.json(await advance.listFields(actor(req), ws(req))));
  crm.post('/fields', gate('crm.settings.fields', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createField(actor(req), ws(req), parse(customFieldBody, req.body))));
  crm.post('/fields/:fieldId/activate', gate('crm.settings.fields', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.activateField(actor(req), ws(req), id(req, 'fieldId'))));
  crm.get('/emails', gate('crm.communication.email', AccessLevel.READ), async (req, res) => res.json(await advance.listEmails(actor(req), ws(req))));
  crm.post('/emails', gate('crm.communication.email', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createEmail(actor(req), ws(req), parse(emailLogBody, req.body))));
  crm.post('/emails/:emailId/log', gate('crm.communication.email', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.logEmail(actor(req), ws(req), id(req, 'emailId'))));
  crm.get('/scheduler', gate('crm.communication.scheduler', AccessLevel.READ), async (req, res) => res.json(await advance.listSlots(actor(req), ws(req))));
  crm.post('/scheduler', gate('crm.communication.scheduler', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createSlot(actor(req), ws(req), parse(schedulerBody, req.body))));
  crm.post('/scheduler/:slotId/book', gate('crm.communication.scheduler', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.bookSlot(actor(req), ws(req), id(req, 'slotId'))));
  crm.get('/saved-reports', gate('crm.analytics.custom', AccessLevel.READ), async (req, res) => res.json(await advance.listReports(actor(req), ws(req))));
  crm.post('/saved-reports', gate('crm.analytics.custom', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createReport(actor(req), ws(req), parse(savedReportBody, req.body))));
  crm.post('/saved-reports/:reportId/publish', gate('crm.analytics.custom', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.publishReport(actor(req), ws(req), id(req, 'reportId'))));

  return {
    advance,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
