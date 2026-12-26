import { type RequestHandler, Router } from 'express';
import { z } from 'zod';

import type { ApprovalEngine } from '../approvals/engine.js';
import type { Logger } from '../common/logger.js';
import { MFG_APPROVAL_DEFAULTS } from '../manufacturing/approval-policies.js';
import { MFG_APPROVAL_TYPES, MFG_SLUGS as M } from '../manufacturing/common.js';
import { mountOperationsRoutes } from '../manufacturing/operations.routes.js';
import { ChangeService } from '../manufacturing/services/change.service.js';
import {
  activateBody, bomBody, bomListQuery, bomPatch, EngineeringService, lookupQuery, workCenterBody, workCenterPatch,
} from '../manufacturing/services/engineering.service.js';
import { InsightsService } from '../manufacturing/services/insights.service.js';
import { planningQuery, PlanningService, planOrdersBody } from '../manufacturing/services/planning.service.js';
import {
  issueBody, operationLogBody, orderBody, orderListQuery, orderPatch, outputBody, ProductionService,
} from '../manufacturing/services/production.service.js';
import { QualityService } from '../manufacturing/services/quality.service.js';
import { SchedulingService } from '../manufacturing/services/scheduling.service.js';
import { ShopFloorService } from '../manufacturing/services/shop-floor.service.js';
import { SubcontractService } from '../manufacturing/services/subcontract.service.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import { SupplyAccess } from '../supply/access.js';
import { StockLedger } from '../supply/ledger.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type ManufacturingDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Manufacturing product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
  /** The shared approval engine; without it engineering changes are approved on submit. */
  readonly approvals?: ApprovalEngine;
  readonly notifier?: PeopleNotifier;
};

export type ManufacturingModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const D = AccessLevel.DELETE;

const explodeQuery = z.object({ quantity: z.coerce.number().gt(0).max(1e9).default(1) });

/** `/api/v1/workspaces/:workspaceId/manufacturing` — BOMs, work centers, production orders and MRP. */
export function createManufacturingModule(deps: ManufacturingDeps): ManufacturingModule {
  const access = new SupplyAccess(new PeopleAccess(deps.permissions), deps.permissions, deps.sql);
  const engineering = new EngineeringService(deps.sql, access);
  const ledger = new StockLedger();
  const production = new ProductionService(deps.sql, access, ledger);
  const planning = new PlanningService(deps.sql, access, production);
  const quality = new QualityService(deps.sql, access, ledger, deps.notifier);
  const change = new ChangeService(deps.sql, access, engineering, production, deps.approvals);
  production.onRelease(quality.onOrderReleased);
  deps.approvals?.register(MFG_APPROVAL_TYPES.changeOrder, {
    label: 'Engineering change order',
    manageSlug: M.changeOrders,
    handler: change.onDecision,
    defaults: MFG_APPROVAL_DEFAULTS[MFG_APPROVAL_TYPES.changeOrder] ?? [],
  });
  const kit = routeKit(deps.permit);
  const { gate, actor, ws, id } = kit;

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('mfg').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/dashboard', gate(M.dashboard, R), async (req, res) => res.json(await planning.dashboard(actor(req), ws(req))));

  // ---- lookups
  r.get('/lookups/items', gate(M.dashboard, R), async (req, res) => res.json(await engineering.items(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/warehouses', gate(M.dashboard, R), async (req, res) => res.json(await engineering.warehouses(actor(req), ws(req))));

  // ---- work centers
  r.get('/work-centers', gate(M.workCenters, R), async (req, res) => res.json(await engineering.workCenters(actor(req), ws(req))));
  r.post('/work-centers', gate(M.workCenters, W), async (req, res) =>
    res.status(201).json(await engineering.createWorkCenter(actor(req), ws(req), parse(workCenterBody, req.body))));
  r.patch('/work-centers/:id', gate(M.workCenters, U), async (req, res) =>
    res.json(await engineering.updateWorkCenter(actor(req), ws(req), id(req), parse(workCenterPatch, req.body))));

  // ---- bills of materials
  r.get('/boms', gate(M.boms, R), async (req, res) => res.json(await engineering.boms(actor(req), ws(req), parse(bomListQuery, req.query))));
  r.post('/boms', gate(M.boms, W), async (req, res) => res.status(201).json(await engineering.createBom(actor(req), ws(req), parse(bomBody, req.body))));
  r.get('/boms/:id', gate(M.boms, R), async (req, res) => res.json(await engineering.bom(actor(req), ws(req), id(req))));
  r.get('/boms/:id/explode', gate(M.boms, R), async (req, res) =>
    res.json(await engineering.explode(actor(req), ws(req), id(req), parse(explodeQuery, req.query).quantity)));
  r.patch('/boms/:id', gate(M.boms, W), async (req, res) => res.json(await engineering.updateBom(actor(req), ws(req), id(req), parse(bomPatch, req.body))));
  r.delete('/boms/:id', gate(M.boms, W), async (req, res) => res.json(await engineering.deleteBom(actor(req), ws(req), id(req))));
  r.post('/boms/:id/activate', gate(M.boms, U), async (req, res) =>
    res.json(await engineering.activateBom(actor(req), ws(req), id(req), parse(activateBody, req.body ?? {}))));
  r.post('/boms/:id/default', gate(M.boms, U), async (req, res) => res.json(await engineering.setDefault(actor(req), ws(req), id(req))));
  r.post('/boms/:id/archive', gate(M.boms, U), async (req, res) => res.json(await engineering.archiveBom(actor(req), ws(req), id(req))));
  r.post('/boms/:id/copy', gate(M.boms, W), async (req, res) => res.status(201).json(await engineering.copyBom(actor(req), ws(req), id(req))));

  // ---- production orders
  r.get('/orders', gate(M.orders, R), async (req, res) => res.json(await production.orders(actor(req), ws(req), parse(orderListQuery, req.query))));
  r.post('/orders', gate(M.orders, U), async (req, res) => res.status(201).json(await production.createOrder(actor(req), ws(req), parse(orderBody, req.body))));
  r.get('/orders/:id', gate(M.orders, R), async (req, res) => res.json(await production.order(actor(req), ws(req), id(req))));
  r.patch('/orders/:id', gate(M.orders, U), async (req, res) => res.json(await production.updateOrder(actor(req), ws(req), id(req), parse(orderPatch, req.body))));
  r.delete('/orders/:id', gate(M.orders, D), async (req, res) => res.json(await production.deleteOrder(actor(req), ws(req), id(req))));
  r.post('/orders/:id/release', gate(M.orders, U), async (req, res) => res.json(await production.release(actor(req), ws(req), id(req))));
  r.post('/orders/:id/cancel', gate(M.orders, U), async (req, res) => res.json(await production.cancel(actor(req), ws(req), id(req))));
  r.post('/orders/:id/close', gate(M.orders, U), async (req, res) => res.json(await production.close(actor(req), ws(req), id(req))));
  r.post('/orders/:id/issue', gate(M.orders, W), async (req, res) => res.json(await production.issue(actor(req), ws(req), id(req), parse(issueBody, req.body))));
  r.post('/orders/:id/operations/:operationId', gate(M.orders, W), async (req, res) =>
    res.json(await production.logOperation(actor(req), ws(req), id(req), id(req, 'operationId'), parse(operationLogBody, req.body))));
  r.post('/orders/:id/output', gate(M.orders, W), async (req, res) => res.json(await production.reportOutput(actor(req), ws(req), id(req), parse(outputBody, req.body))));

  // ---- planning
  r.get('/planning', gate(M.planning, R), async (req, res) => res.json(await planning.plan(actor(req), ws(req), parse(planningQuery, req.query))));
  r.post('/planning/orders', gate(M.planning, U), async (req, res) =>
    res.status(201).json(await planning.createPlannedOrders(actor(req), ws(req), parse(planOrdersBody, req.body))));

  mountOperationsRoutes(r, kit, {
    shopFloor: new ShopFloorService(deps.sql, access),
    scheduling: new SchedulingService(deps.sql, access),
    quality,
    change,
    subcontract: new SubcontractService(deps.sql, access, production),
    insights: new InsightsService(deps.sql, access),
  });

  return { mounts: [{ path: '/api/v1/workspaces/:workspaceId/manufacturing', router: r }] };
}
