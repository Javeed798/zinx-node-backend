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
  formBody,
  playbookBody,
  retainerBody,
  retentionBody,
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

  const work = Router({ mergeParams: true });
  work.use(owned(['/forms']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/forms', gate('work.forms', AccessLevel.READ), async (req, res) => res.json(await advance.listForms(actor(req), ws(req))));
  work.post('/forms', gate('work.forms', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createForm(actor(req), ws(req), parse(formBody, req.body))));
  work.post('/forms/:formId/publish', gate('work.forms', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.publishForm(actor(req), ws(req), id(req, 'formId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/retainers']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/retainers', gate('finance.retainers', AccessLevel.READ), async (req, res) => res.json(await advance.listRetainers(actor(req), ws(req))));
  finance.post('/retainers', gate('finance.retainers', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createRetainer(actor(req), ws(req), parse(retainerBody, req.body))));
  finance.post('/retainers/:retainerId/receive', gate('finance.retainers', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.receiveRetainer(actor(req), ws(req), id(req, 'retainerId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/retention']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/retention', gate('insights.retention', AccessLevel.READ), async (req, res) => res.json(await advance.listRetention(actor(req), ws(req))));
  insights.post('/retention', gate('insights.retention', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createRetention(actor(req), ws(req), parse(retentionBody, req.body))));
  insights.post('/retention/:retentionId/close', gate('insights.retention', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.closeRetention(actor(req), ws(req), id(req, 'retentionId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/playbooks']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/playbooks', gate('service.playbooks', AccessLevel.READ), async (req, res) => res.json(await advance.listPlaybooks(actor(req), ws(req))));
  service.post('/playbooks', gate('service.playbooks', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await advance.createPlaybook(actor(req), ws(req), parse(playbookBody, req.body))));
  service.post('/playbooks/:playbookId/ready', gate('service.playbooks', AccessLevel.UPDATE), async (req, res) =>
    res.json(await advance.readyPlaybook(actor(req), ws(req), id(req, 'playbookId'))));

  return {
    advance,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm },
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
    ],
  };
}
