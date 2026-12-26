import { type Request, type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { ApprovalEngine } from '../approvals/engine.js';
import { createApprovalRouter } from '../approvals/routes.js';
import type { Clock } from '../common/clock.js';
import type { Logger } from '../common/logger.js';
import { parse, workspaceParam } from '../controllers/people/leave-parse.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { actorOf } from '../http/actor.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import type { CacheStore } from '../platform/cache/cache-store.js';
import { LruMemoryCache } from '../platform/cache/lru-memory-cache.js';
import { ReadThroughCache } from '../platform/cache/read-through.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { OutboxRelay } from '../platform/messaging/outbox.js';
import type { RatePolicy } from '../platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { AuthService } from '../services/auth.service.js';
import type { PeopleFileStore } from '../services/people/file-store.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { PeopleNotifier } from '../services/people/people-notifier.js';
import { workflowHooks } from '../services/people/workflow-hooks.js';
import { SupplyAccess } from '../supply/access.js';
import { SUPPLY_APPROVAL_DEFAULTS } from '../supply/approval-policies.js';
import { BudgetLedger } from '../supply/budget.js';
import { APPROVAL_TYPES, SUPPLY_SLUGS } from '../supply/common.js';
import type { SupplyContext } from '../supply/context.js';
import { IntegrationRegistry } from '../supply/integrations.js';
import { StockLedger } from '../supply/ledger.js';
import { mountAssetRoutes } from '../supply/routes/assets.routes.js';
import { mountFinanceRoutes } from '../supply/routes/finance.routes.js';
import { mountPayablesRoutes } from '../supply/routes/payables.routes.js';
import { mountSpendAnalyticsRoutes } from '../supply/routes/spend-analytics.routes.js';
import { mountWarehouseTaskRoutes } from '../supply/routes/warehouse-task.routes.js';
import { WarehouseTaskService } from '../supply/services/warehouse-task.service.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { DataSource } from 'typeorm';
import { mountSupplierQualityRoutes } from '../supply/routes/supplier-quality.routes.js';
import { mountInventoryControlRoutes } from '../supply/routes/inventory-control.routes.js';
import { mountInventoryRoutes } from '../supply/routes/inventory.routes.js';
import { routeKit } from '../supply/routes/kit.js';
import { createPortalPublicRouter, createPortalRouter, type PortalPublicLimits } from '../supply/routes/portal.routes.js';
import { mountPlanningRoutes } from '../supply/routes/planning.routes.js';
import { mountPlatformRoutes } from '../supply/routes/platform.routes.js';
import { mountProcurementRoutes } from '../supply/routes/procurement.routes.js';
import { AnalyticsService } from '../supply/services/analytics.service.js';
import { AssetService } from '../supply/services/asset.service.js';
import { AttachmentService } from '../supply/services/attachment.service.js';
import { SupplyAutomation } from '../supply/services/automation.service.js';
import { CatalogService } from '../supply/services/catalog.service.js';
import { CycleCountService } from '../supply/services/cycle-count.service.js';
import { FinanceService } from '../supply/services/finance.service.js';
import { PayablesService } from '../supply/services/payables.service.js';
import { SpendAnalyticsService } from '../supply/services/spend-analytics.service.js';
import { SupplierQualityService } from '../supply/services/supplier-quality.service.js';
import { InternalReplenishmentService } from '../supply/services/internal-replenishment.service.js';
import { KitService } from '../supply/services/kit.service.js';
import { LabelService } from '../supply/services/labels.service.js';
import { LogisticsService } from '../supply/services/logistics.service.js';
import { MaintenanceService } from '../supply/services/maintenance.service.js';
import { PlanningService } from '../supply/services/planning.service.js';
import { PurchaseOrderService } from '../supply/services/po.service.js';
import { VendorPortalService } from '../supply/services/portal.service.js';
import { ProcurementService } from '../supply/services/procurement.service.js';
import { PutawayService } from '../supply/services/putaway.service.js';
import { CrossDockService } from '../supply/services/cross-dock.service.js';
import { mountCrossDockRoutes } from '../supply/routes/cross-dock.routes.js';
import { SalesStock } from '../sales/stock.js';
import { ReceivingService } from '../supply/services/receiving.service.js';
import { SourcingService } from '../supply/services/sourcing.service.js';
import { StockInsightService } from '../supply/services/stock-insight.service.js';
import { StockService } from '../supply/services/stock.service.js';
import { UnitVariantService } from '../supply/services/unit-variant.service.js';
import { VendorService } from '../supply/services/vendor.service.js';
import { WarehouseService } from '../supply/services/warehouse.service.js';

export type SupplyDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly outbox: OutboxRelay;
  readonly files: PeopleFileStore;
  readonly mailer: Mailer;
  readonly logger: Logger;
  readonly frontendUrl: string;
  /** Gates every internal route behind the workspace having the Supply Chain product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  /** Forwards `scm.*` app events into the workspace automation builder. */
  readonly appEvents?: { dispatchAppEvent(workspaceId: string, eventKey: string, payload: Record<string, unknown>): Promise<unknown> };
  /** Core identity services used by the supplier portal; the portal is disabled without them. */
  readonly identity?: { users: UserRepository; hasher: PasswordHasher; auth: AuthService; clock: Clock };
  /** Shares public-portal rate limits across instances; per-process memory limits without it. */
  readonly redisUrl?: string;
  /** `Idempotency-Key` handling for unsafe requests; defaults to the shared Postgres-backed store. */
  readonly idempotent?: RequestHandler;
  /** Backing store for short-lived dashboard caches; a bounded per-process LRU without it. */
  readonly cache?: CacheStore;
  /** TypeORM data source for entity-backed modules (warehouse tasks); those routes are not mounted without it. */
  readonly orm?: DataSource;
};

/** Dashboards tolerate this much staleness in exchange for not re-aggregating on every visit. */
const DASHBOARD_TTL_SECONDS = 15;

const MINUTE = 60_000;
const PORTAL_POLICIES = {
  lookup: { name: 'scm-portal-lookup', limit: 60, windowMs: 10 * MINUTE },
  registerIp: { name: 'scm-portal-register-ip', limit: 5, windowMs: 60 * MINUTE },
  registerEmail: { name: 'scm-portal-register-email', limit: 3, windowMs: 60 * MINUTE },
  accept: { name: 'scm-portal-accept', limit: 10, windowMs: 10 * MINUTE },
} satisfies Record<string, RatePolicy>;

function portalLimits(deps: SupplyDeps): PortalPublicLimits {
  const limiter =
    deps.redisUrl && process.env.RATE_LIMIT_BACKEND !== 'memory'
      ? new ObservedRateLimiter(new RedisRateLimiter(deps.redisUrl, new MemoryRateLimiter(), deps.logger), 'redis')
      : new ObservedRateLimiter(new MemoryRateLimiter(), 'memory');
  return {
    lookup: rateLimit(limiter, { policy: PORTAL_POLICIES.lookup, key: rateKeys.ip }),
    register: rateLimit(limiter, { policy: PORTAL_POLICIES.registerIp, key: rateKeys.ip }, { policy: PORTAL_POLICIES.registerEmail, key: rateKeys.bodyField('email') }),
    accept: rateLimit(limiter, { policy: PORTAL_POLICIES.accept, key: rateKeys.ip }),
  };
}

export type SupplyModule = {
  readonly router: Router;
  readonly mounts: readonly { path: string; router: Router }[];
  /** Shared with sibling modules (e.g. Manufacturing) so they register their own approval types. */
  readonly approvals: ApprovalEngine;
  readonly notifier: PeopleNotifier;
  /** Lets Sales raise drop-ship purchase orders through the same approval and budget path. */
  readonly purchaseOrders: PurchaseOrderService;
  tick(only?: readonly string[]): Promise<void>;
  start(): void;
  stop(): void;
};

const S = SUPPLY_SLUGS;
const dashboardQuery = z.object({ days: z.coerce.number().int().min(7).max(90).default(14) });
const TICK_MS = 5 * 60 * 1000;

/** `/api/v1/workspaces/:workspaceId/supply` — inventory, procurement, vendors, warehouse, assets & payables. */
export function createSupplyRouter(deps: SupplyDeps): Router {
  return createSupplyModule(deps).router;
}

export function createSupplyModule(deps: SupplyDeps): SupplyModule {
  const people = new PeopleAccess(deps.permissions);
  const notifier = new PeopleNotifier(deps.outbox);
  const access = new SupplyAccess(people, deps.permissions, deps.sql);
  const approvals = new ApprovalEngine(deps.sql, notifier, deps.logger);
  const ctx: SupplyContext = {
    sql: deps.sql,
    access,
    ledger: new StockLedger(),
    approvals,
    notifier,
    files: deps.files,
    mailer: deps.mailer,
    logger: deps.logger,
    integrations: new IntegrationRegistry(deps.logger),
    frontendUrl: deps.frontendUrl,
    emit: (workspaceId, eventKey, payload) => {
      const sink = deps.appEvents;
      if (!sink) return;
      // Fire-and-forget: automation failures must never roll back a stock or finance transaction.
      setImmediate(() => {
        sink.dispatchAppEvent(workspaceId, eventKey, payload).catch((error: unknown) => {
          deps.logger.warn({ eventKey, workspaceId, error: error instanceof Error ? error.message : String(error) }, 'supply app event dispatch failed');
        });
      });
    },
  };

  const budgets = new BudgetLedger();
  const catalog = new CatalogService(ctx);
  const warehouses = new WarehouseService(ctx);
  const stock = new StockService(ctx);
  const vendors = new VendorService(ctx);
  const pos = new PurchaseOrderService(ctx, budgets);
  const procurement = new ProcurementService(ctx, budgets, stock);
  const receiving = new ReceivingService(ctx, pos, stock);
  const assets = new AssetService(ctx);
  const maintenance = new MaintenanceService(ctx);
  const finance = new FinanceService(ctx, budgets);
  const labels = new LabelService(ctx);
  const dashboardCache = new ReadThroughCache(deps.cache ?? new LruMemoryCache(500), DASHBOARD_TTL_SECONDS, 'scm');
  const analytics = new AnalyticsService(ctx, dashboardCache);
  const attachments = new AttachmentService(ctx);
  const sourcing = new SourcingService(ctx, pos);
  const planning = new PlanningService(ctx, procurement);
  const logistics = new LogisticsService(ctx, receiving);
  const cycles = new CycleCountService(ctx);
  const internalReplenishment = new InternalReplenishmentService(ctx, stock);
  const putaway = new PutawayService(ctx, warehouses);
  const orm = deps.orm ? new OrmUnitOfWork(deps.orm, deps.logger) : undefined;
  const warehouseTasks = orm ? new WarehouseTaskService(ctx, orm, stock, putaway) : undefined;
  const crossDock = orm && warehouseTasks ? new CrossDockService(ctx, orm, stock, new SalesStock(ctx.ledger), warehouseTasks) : undefined;
  const automation = new SupplyAutomation(ctx, {
    approvals, stock, procurement, pos, assets, maintenance, finance, vendors, planning, logistics, cycles, internalReplenishment, warehouseTasks,
  });

  procurement.bindPurchaseOrders(pos.fromQuotation);
  assets.bindMaintenance(maintenance.fromIncident);
  workflowHooks.register(assets.workflowHooks());

  const register = (type: string, label: string, manageSlug: string, handler: Parameters<ApprovalEngine['register']>[1]['handler']) =>
    approvals.register(type, { label, manageSlug, handler, defaults: SUPPLY_APPROVAL_DEFAULTS[type] ?? [] });
  register(APPROVAL_TYPES.adjustment, 'Stock adjustment', S.adjustments, stock.onAdjustmentDecision);
  register(APPROVAL_TYPES.transfer, 'Stock transfer', S.transfers, stock.onTransferDecision);
  register(APPROVAL_TYPES.requisition, 'Purchase requisition', S.requisitions, procurement.onDecision);
  register(APPROVAL_TYPES.purchaseOrder, 'Purchase order', S.purchaseOrders, pos.onDecision);
  register(APPROVAL_TYPES.vendor, 'Vendor onboarding', S.vendors, vendors.onDecision);
  register(APPROVAL_TYPES.purchaseReturn, 'Purchase return', S.returns, receiving.onReturnDecision);
  register(APPROVAL_TYPES.invoice, 'Vendor invoice', S.invoices, finance.onInvoiceDecision);
  register(APPROVAL_TYPES.assetAssignment, 'Asset assignment', S.assets, assets.onAssignmentDecision);
  register(APPROVAL_TYPES.disposal, 'Asset disposal', S.assets, assets.onDisposalDecision);
  register(APPROVAL_TYPES.maintenance, 'Maintenance work order', S.maintenance, maintenance.onDecision);
  register(APPROVAL_TYPES.contract, 'Vendor contract', S.contracts, finance.onContractDecision);
  register(APPROVAL_TYPES.agreement, 'Purchase agreement', S.agreements, sourcing.onAgreementDecision);

  const kit = routeKit(deps.permit);
  const upload = deps.files.single;
  const idem = deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger });
  // Multipart bodies are parsed after this runs, so their fingerprint would ignore the file itself.
  const once: RequestHandler = (req, res, next) => (req.is('multipart/form-data') ? next() : idem(req, res, next));

  // ---- internal (staff) API
  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('scm').handler);
  r.use(once);

  r.get('/dashboard', kit.gate(S.dashboard, AccessLevel.READ), async (req, res) => {
    const query = parse(dashboardQuery, req.query);
    res.json(await dashboard(ctx, dashboardCache, req, workspaceParam(req), query.days));
  });
  mountInventoryRoutes(r, kit, { catalog, warehouses, stock, labels, procurement });
  mountProcurementRoutes(r, kit, { procurement, pos, receiving, vendors });
  mountAssetRoutes(r, kit, { assets, maintenance, procurement });
  mountFinanceRoutes(r, kit, { finance });
  mountPayablesRoutes(r, kit, { payables: new PayablesService(ctx) });
  const supplierQuality = new SupplierQualityService(ctx);
  mountSupplierQualityRoutes(r, kit, { quality: supplierQuality });
  mountSpendAnalyticsRoutes(r, kit, { spend: new SpendAnalyticsService(ctx) });
  mountPlatformRoutes(r, kit, { analytics, attachments, automation, upload });
  mountPlanningRoutes(r, kit, { planning, sourcing, logistics });
  mountInventoryControlRoutes(r, kit, {
    insight: new StockInsightService(ctx),
    cycles,
    putaway,
    replenishment: internalReplenishment,
    units: new UnitVariantService(ctx),
    kits: new KitService(ctx),
  });
  if (warehouseTasks) mountWarehouseTaskRoutes(r, kit, { tasks: warehouseTasks });
  if (crossDock) mountCrossDockRoutes(r, kit, { crossDock });

  const mounts: { path: string; router: Router }[] = [
    { path: '/api/v1/workspaces/:workspaceId/supply', router: r },
    {
      path: '/api/v1/workspaces/:workspaceId/approvals',
      router: createApprovalRouter({ sql: deps.sql, engine: approvals, people, permissions: deps.permissions, requireAuth: deps.requireAuth }),
    },
    { path: '/api/v1/supply-scan', router: scanResolver(ctx, deps.requireAuth) },
  ];

  if (deps.identity) {
    const portal = new VendorPortalService(ctx, deps.identity, vendors, procurement, pos, receiving, finance, attachments, logistics, supplierQuality);
    mounts.push({ path: '/api/v1/public/supply', router: createPortalPublicRouter(portal, portalLimits(deps)) });
    mounts.push({ path: '/api/v1/vendor-portal', router: createPortalRouter(portal, { requireAuth: deps.requireAuth.handler, upload, idempotent: once }) });
  }

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await automation.tick();
    } catch (error) {
      deps.logger.error({ error: error instanceof Error ? error.message : String(error) }, 'supply automation tick failed');
    } finally {
      running = false;
    }
  };

  return {
    router: r,
    mounts,
    approvals,
    notifier,
    purchaseOrders: pos,
    /** One scheduler pass, optionally limited to some workspaces. */
    tick: (only?: readonly string[]) => automation.tick(only ?? null),
    start() {
      if (timer) return;
      const first = setTimeout(() => void tick(), 30_000);
      first.unref();
      timer = setInterval(() => void tick(), TICK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

const QR_SOURCES = [
  { type: 'item', sql: `SELECT id, workspace_id AS "workspaceId" FROM scm_items WHERE qr_token = $1 AND deleted_at IS NULL` },
  { type: 'asset', sql: `SELECT id, workspace_id AS "workspaceId" FROM peo_assets WHERE qr_token = $1 AND deleted_at IS NULL` },
  { type: 'warehouse', sql: `SELECT id, workspace_id AS "workspaceId" FROM scm_warehouses WHERE qr_token = $1 AND deleted_at IS NULL` },
  { type: 'location', sql: `SELECT id, workspace_id AS "workspaceId" FROM scm_locations WHERE qr_token = $1` },
  { type: 'transfer', sql: `SELECT id, workspace_id AS "workspaceId" FROM scm_stock_transfers WHERE qr_token = $1` },
] as const;

/**
 * `GET /api/v1/supply-scan/:token` — resolves a printed QR label to its workspace and record.
 * Tokens are unguessable, but the caller must still hold scanner access in the owning workspace;
 * anything else is reported as not found so labels never leak across tenants.
 */
function scanResolver(ctx: SupplyContext, requireAuth: RequireAuthMiddleware): Router {
  const r = Router();
  r.use(requireAuth.handler);
  r.get('/:token', async (req, res) => {
    const token = parse(z.string().trim().min(8).max(128), req.params.token);
    const actor = actorOf(req);
    let found: { type: string; id: string; workspaceId: string; organizationId: string } | null = null;
    try {
      found = await ctx.sql.read(async (tx) => {
        for (const source of QR_SOURCES) {
          const rows = await tx.query<{ id: string; workspaceId: string }>(source.sql, [token]);
          const row = rows[0];
          if (!row) continue;
          const scope = await ctx.access.scope(tx, actor, row.workspaceId, S.scanner);
          return { type: source.type, id: row.id, workspaceId: row.workspaceId, organizationId: scope.organizationId };
        }
        return null;
      });
    } catch {
      found = null;
    }
    if (!found) throw new NotFoundError('Label');
    res.json(found);
  });
  return r;
}

async function dashboard(ctx: SupplyContext, cache: ReadThroughCache, req: Request, workspaceId: string, days: number) {
  const scope = await ctx.sql.read((tx) => ctx.access.scope(tx, actorOf(req), workspaceId, S.dashboard));
  const cost = ctx.access.canSeeCost(scope);
  return cache.get(`dashboard:${workspaceId}:${cost ? 'cost' : 'qty'}:${days}`, () => dashboardData(ctx, workspaceId, days, cost, scope.settings.baseCurrency));
}

async function dashboardData(ctx: SupplyContext, workspaceId: string, days: number, cost: boolean, currency: string) {
  return ctx.sql.read(async (tx) => {
    const [totals] = await tx.query<Record<string, number>>(
      `WITH stock AS (
         SELECT i.id, i.item_type, greatest(i.reorder_level, i.min_stock)::float AS floor,
                coalesce(sum(b.on_hand), 0)::float AS on_hand, coalesce(sum(b.reserved), 0)::float AS reserved,
                coalesce(sum(b.value), 0)::float AS value
           FROM scm_items i LEFT JOIN scm_stock_balances b ON b.item_id = i.id
          WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active
          GROUP BY i.id)
       SELECT count(*)::int AS items,
              count(*) FILTER (WHERE on_hand > 0)::int AS "inStock",
              count(*) FILTER (WHERE item_type <> 'service' AND floor > 0 AND on_hand - reserved <= floor AND on_hand - reserved > 0)::int AS "lowStock",
              count(*) FILTER (WHERE item_type <> 'service' AND on_hand - reserved <= 0)::int AS "outOfStock",
              coalesce(sum(on_hand), 0)::float AS units,
              coalesce(sum(reserved), 0)::float AS reserved,
              coalesce(sum(value), 0)::float AS value,
              (SELECT count(*)::int FROM scm_warehouses w WHERE w.workspace_id = $1 AND w.deleted_at IS NULL AND w.status = 'active') AS warehouses,
              (SELECT count(*)::int FROM scm_stock_adjustments a WHERE a.workspace_id = $1 AND a.status IN ('draft','pending_approval')) AS "openAdjustments"
         FROM stock`,
      [workspaceId],
    );
    const attention = await tx.query(
      `SELECT i.id, i.sku, i.name, u.code AS uom, greatest(i.reorder_level, i.min_stock)::float AS "reorderLevel",
              i.reorder_qty::float AS "reorderQty", coalesce(sum(b.on_hand - b.reserved), 0)::float AS available
         FROM scm_items i JOIN scm_uoms u ON u.id = i.stock_uom_id
         LEFT JOIN scm_stock_balances b ON b.item_id = i.id
        WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type <> 'service'
        GROUP BY i.id, u.code
       HAVING coalesce(sum(b.on_hand - b.reserved), 0) <= greatest(i.reorder_level, i.min_stock)
        ORDER BY coalesce(sum(b.on_hand - b.reserved), 0) / nullif(greatest(i.reorder_level, i.min_stock, 1), 0), i.name
        LIMIT 8`,
      [workspaceId],
    );
    const byWarehouse = await tx.query(
      `SELECT w.id, w.code, w.name, coalesce(sum(b.on_hand), 0)::float AS units,
              count(DISTINCT b.item_id) FILTER (WHERE b.on_hand <> 0)::int AS skus,
              ${cost ? 'coalesce(sum(b.value), 0)::float' : 'NULL::float'} AS value
         FROM scm_warehouses w LEFT JOIN scm_stock_balances b ON b.warehouse_id = w.id
        WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
        GROUP BY w.id ORDER BY units DESC, w.name LIMIT 8`,
      [workspaceId],
    );
    // One range scan of the window, bucketed by day, then gap-filled.
    const flow = await tx.query(
      `WITH f AS (
         SELECT l.occurred_at::date AS day, sum(l.quantity) FILTER (WHERE l.quantity > 0) AS qin, -sum(l.quantity) FILTER (WHERE l.quantity < 0) AS qout
           FROM scm_stock_ledger l
          WHERE l.workspace_id = $1 AND l.bucket = 'on_hand' AND l.occurred_at >= current_date - ($2::int - 1)
          GROUP BY 1)
       SELECT d::date::text AS day, coalesce(f.qin, 0)::float AS "in", coalesce(f.qout, 0)::float AS "out"
         FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') d
         LEFT JOIN f ON f.day = d::date
        ORDER BY d`,
      [workspaceId, days],
    );
    const recent = await tx.query(
      `SELECT l.id, l.movement_type AS "movementType", l.quantity::float AS quantity, l.source_ref AS "sourceRef",
              l.reason, l.occurred_at AS "occurredAt", i.sku, i.name AS "itemName", w.name AS "warehouseName"
         FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id JOIN scm_warehouses w ON w.id = l.warehouse_id
        WHERE l.workspace_id = $1 ORDER BY l.seq DESC LIMIT 8`,
      [workspaceId],
    );
    return {
      currency,
      totals: { ...totals, value: cost ? (totals?.value ?? 0) : null },
      attention,
      byWarehouse,
      flow,
      recent,
    };
  });
}
