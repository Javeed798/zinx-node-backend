import { type RequestHandler, Router } from 'express';

import type { Logger } from '../common/logger.js';
import {
  acceptBody, cpqSettingsBody, DD_SLUGS, DealDeskService, decisionBody, declineBody, manualAcceptBody, quoteBody, quoteListQuery, quotePatch, tokenParam,
} from '../deal-desk/deal-desk.service.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { RatePolicy } from '../platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { SupplyAccess } from '../supply/access.js';
import { clientMeta, parse, routeKit } from '../supply/routes/kit.js';

export type DealDeskDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
  readonly redisUrl?: string | null;
};

export type DealDeskModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const MINUTE = 60_000;
const POLICIES = {
  view: { name: 'dd-quote-view', limit: 120, windowMs: 10 * MINUTE },
  respond: { name: 'dd-quote-respond', limit: 10, windowMs: 10 * MINUTE },
} satisfies Record<string, RatePolicy>;

/**
 * `/api/v1/workspaces/:workspaceId/deal-desk` — CPQ quotes, approvals and policy;
 * `/api/v1/public/quotes/:token` — the customer's view of a sent quote, where they accept or decline.
 */
export function createDealDeskModule(deps: DealDeskDeps): DealDeskModule {
  const access = new SupplyAccess(new PeopleAccess(deps.permissions), deps.permissions, deps.sql);
  const desk = new DealDeskService(deps.sql, access);
  const { gate, actor, ws, id } = routeKit(deps.permit);
  const Q = DD_SLUGS.quotes;

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('crm').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/settings', gate(Q, R), async (req, res) => res.json(await desk.settings(actor(req), ws(req))));
  r.put('/settings', gate(DD_SLUGS.approvals, U), async (req, res) => res.json(await desk.updateSettings(actor(req), ws(req), parse(cpqSettingsBody, req.body))));
  r.get('/quotes', gate(Q, R), async (req, res) => res.json(await desk.list(actor(req), ws(req), parse(quoteListQuery, req.query))));
  r.post('/quotes', gate(Q, W), async (req, res) => res.status(201).json(await desk.create(actor(req), ws(req), parse(quoteBody, req.body))));
  r.get('/quotes/:id', gate(Q, R), async (req, res) => res.json(await desk.quote(actor(req), ws(req), id(req))));
  r.patch('/quotes/:id', gate(Q, W), async (req, res) => res.json(await desk.update(actor(req), ws(req), id(req), parse(quotePatch, req.body))));
  r.delete('/quotes/:id', gate(Q, U), async (req, res) => res.json(await desk.remove(actor(req), ws(req), id(req))));
  r.post('/quotes/:id/send', gate(Q, W), async (req, res) => res.json(await desk.send(actor(req), ws(req), id(req), parse(decisionBody, req.body ?? {}))));
  r.post('/quotes/:id/approve', gate(DD_SLUGS.approvals, U), async (req, res) =>
    res.json(await desk.decide(actor(req), ws(req), id(req), 'approve', parse(decisionBody, req.body ?? {}))));
  r.post('/quotes/:id/reject', gate(DD_SLUGS.approvals, U), async (req, res) =>
    res.json(await desk.decide(actor(req), ws(req), id(req), 'reject', parse(decisionBody, req.body ?? {}))));
  r.post('/quotes/:id/withdraw', gate(Q, W), async (req, res) => res.json(await desk.withdraw(actor(req), ws(req), id(req))));
  r.post('/quotes/:id/revise', gate(Q, W), async (req, res) => res.status(201).json(await desk.revise(actor(req), ws(req), id(req))));
  r.post('/quotes/:id/accept', gate(Q, U), async (req, res) =>
    res.json(await desk.markAccepted(actor(req), ws(req), id(req), parse(manualAcceptBody, req.body))));

  const limiter =
    deps.redisUrl && process.env.RATE_LIMIT_BACKEND !== 'memory'
      ? new ObservedRateLimiter(new RedisRateLimiter(deps.redisUrl, new MemoryRateLimiter(), deps.logger), 'redis')
      : new ObservedRateLimiter(new MemoryRateLimiter(), 'memory');
  const view = rateLimit(limiter, { policy: POLICIES.view, key: rateKeys.ip });
  const respond = rateLimit(limiter, { policy: POLICIES.respond, key: rateKeys.ip });
  const pub = Router();
  pub.get('/:token', view, async (req, res) => res.json(await desk.publicView(parse(tokenParam, req.params.token), clientMeta(req))));
  pub.post('/:token/accept', view, respond, async (req, res) =>
    res.json(await desk.publicAccept(parse(tokenParam, req.params.token), parse(acceptBody, req.body), clientMeta(req))));
  pub.post('/:token/decline', view, respond, async (req, res) =>
    res.json(await desk.publicDecline(parse(tokenParam, req.params.token), parse(declineBody, req.body ?? {}), clientMeta(req))));

  return {
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/deal-desk', router: r },
      { path: '/api/v1/public/quotes', router: pub },
    ],
  };
}
