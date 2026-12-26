import { type RequestHandler, Router } from 'express';

import type { Logger } from '../common/logger.js';
import {
  checkinBody, dashboardBody, dashboardPatch, goalBody, goalListQuery, goalPatch, INS_SLUGS as S, InsightsService, rangeQuery,
} from '../insights/insights.service.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type InsightsDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Insights product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
};

export type InsightsModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;

/** `/api/v1/workspaces/:workspaceId/insights` — cross-module KPIs, saved dashboards and KPI goals. */
export function createInsightsModule(deps: InsightsDeps): InsightsModule {
  const insights = new InsightsService(deps.sql, new PeopleAccess(deps.permissions), deps.permissions);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('ins').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/metrics', gate(S.dashboards, R), async (req, res) => res.json(await insights.catalog(actor(req), ws(req))));
  r.get('/overview', gate(S.dashboards, R), async (req, res) => res.json(await insights.overview(actor(req), ws(req), parse(rangeQuery, req.query))));

  r.get('/dashboards', gate(S.dashboards, R), async (req, res) => res.json(await insights.dashboards(actor(req), ws(req))));
  r.post('/dashboards', gate(S.dashboards, W), async (req, res) =>
    res.status(201).json(await insights.createDashboard(actor(req), ws(req), parse(dashboardBody, req.body))));
  r.get('/dashboards/:id', gate(S.dashboards, R), async (req, res) =>
    res.json(await insights.dashboard(actor(req), ws(req), id(req), parse(rangeQuery, req.query))));
  r.patch('/dashboards/:id', gate(S.dashboards, W), async (req, res) =>
    res.json(await insights.updateDashboard(actor(req), ws(req), id(req), parse(dashboardPatch, req.body))));
  r.delete('/dashboards/:id', gate(S.dashboards, W), async (req, res) => res.json(await insights.deleteDashboard(actor(req), ws(req), id(req))));

  r.get('/members', gate(S.goals, R), async (req, res) => res.json(await insights.members(actor(req), ws(req))));
  r.get('/goals', gate(S.goals, R), async (req, res) => res.json(await insights.goals(actor(req), ws(req), parse(goalListQuery, req.query))));
  r.post('/goals', gate(S.goals, W), async (req, res) => res.status(201).json(await insights.createGoal(actor(req), ws(req), parse(goalBody, req.body))));
  r.get('/goals/:id', gate(S.goals, R), async (req, res) => res.json(await insights.goal(actor(req), ws(req), id(req))));
  r.patch('/goals/:id', gate(S.goals, W), async (req, res) => res.json(await insights.updateGoal(actor(req), ws(req), id(req), parse(goalPatch, req.body))));
  r.post('/goals/:id/close', gate(S.goals, W), async (req, res) => res.json(await insights.setGoalStatus(actor(req), ws(req), id(req), 'closed')));
  r.post('/goals/:id/reopen', gate(S.goals, W), async (req, res) => res.json(await insights.setGoalStatus(actor(req), ws(req), id(req), 'active')));
  r.delete('/goals/:id', gate(S.goals, W), async (req, res) => res.json(await insights.deleteGoal(actor(req), ws(req), id(req))));
  r.post('/goals/:id/checkins', gate(S.goals, R), async (req, res) =>
    res.status(201).json(await insights.checkin(actor(req), ws(req), id(req), parse(checkinBody, req.body))));

  return { mounts: [{ path: '/api/v1/workspaces/:workspaceId/insights', router: r }] };
}
