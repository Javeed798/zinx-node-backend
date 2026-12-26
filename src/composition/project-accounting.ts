import { type RequestHandler, Router } from 'express';

import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import {
  costBody, costPatch, PA_SLUG, portfolioQuery, ProjectAccountingService, projectInvoiceBody, ratesBody, settingsBody,
} from '../project-accounting/project-accounting.service.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { SupplyAccess } from '../supply/access.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type ProjectAccountingDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Work product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
};

export type ProjectAccountingModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

/** `/api/v1/workspaces/:workspaceId/project-accounting` — budgets, costs, profitability and T&M billing for Work projects. */
export function createProjectAccountingModule(deps: ProjectAccountingDeps): ProjectAccountingModule {
  const access = new SupplyAccess(new PeopleAccess(deps.permissions), deps.permissions, deps.sql);
  const pa = new ProjectAccountingService(deps.sql, access);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('wrk').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/customers', gate(PA_SLUG, R), async (req, res) =>
    res.json(await pa.customers(actor(req), ws(req), typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) || undefined : undefined)));
  r.get('/projects', gate(PA_SLUG, R), async (req, res) => res.json(await pa.portfolio(actor(req), ws(req), parse(portfolioQuery, req.query))));
  r.get('/projects/:id', gate(PA_SLUG, R), async (req, res) => res.json(await pa.project(actor(req), ws(req), id(req))));
  r.put('/projects/:id/settings', gate(PA_SLUG, U), async (req, res) =>
    res.json(await pa.updateSettings(actor(req), ws(req), id(req), parse(settingsBody, req.body))));
  r.put('/projects/:id/rates', gate(PA_SLUG, U), async (req, res) => res.json(await pa.updateRates(actor(req), ws(req), id(req), parse(ratesBody, req.body))));
  r.post('/projects/:id/costs', gate(PA_SLUG, W), async (req, res) =>
    res.status(201).json(await pa.addCost(actor(req), ws(req), id(req), parse(costBody, req.body))));
  r.patch('/projects/:id/costs/:costId', gate(PA_SLUG, U), async (req, res) =>
    res.json(await pa.updateCost(actor(req), ws(req), id(req), id(req, 'costId'), parse(costPatch, req.body))));
  r.delete('/projects/:id/costs/:costId', gate(PA_SLUG, U), async (req, res) => res.json(await pa.deleteCost(actor(req), ws(req), id(req), id(req, 'costId'))));
  r.get('/projects/:id/billable', gate(PA_SLUG, R), async (req, res) => res.json(await pa.billable(actor(req), ws(req), id(req))));
  r.post('/projects/:id/invoices', gate(PA_SLUG, U), async (req, res) =>
    res.status(201).json(await pa.invoice(actor(req), ws(req), id(req), parse(projectInvoiceBody, req.body))));

  return { mounts: [{ path: '/api/v1/workspaces/:workspaceId/project-accounting', router: r }] };
}
