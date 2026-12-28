import { type RequestHandler, Router } from 'express';

import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { RatePolicy } from '../platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { ServiceAccess, SVC_SLUGS as S } from '../service/common.js';
import { articleBody, articleListQuery, articlePatch, feedbackBody, KnowledgeService } from '../service/services/knowledge.service.js';
import {
  portalSettingsBody,
  PortalService,
  publicArticleQuery,
  publicFeedbackBody,
  publicRatingBody,
  publicReplyBody,
  publicTicketBody,
  slugParam,
  tokenParam,
} from '../service/services/portal.service.js';
import { policyBody, policyPatch, SlaService } from '../service/services/sla.service.js';
import {
  articleLinkBody,
  lookupQuery,
  ratingBody,
  replyBody,
  statusBody,
  ticketBody,
  ticketListQuery,
  ticketPatch,
  TicketsService,
} from '../service/services/tickets.service.js';
import { billingQuery, escalateBody, serviceInvoiceBody, ServiceWorkService, timeBody } from '../service/services/work.service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type ServiceDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Service product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
  readonly redisUrl?: string | null;
};

export type ServiceModule = {
  readonly mounts: readonly { path: string; router: Router }[];
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const D = AccessLevel.DELETE;
const MINUTE = 60_000;
const POLICIES = {
  view: { name: 'svc-portal-view', limit: 120, windowMs: 10 * MINUTE },
  write: { name: 'svc-portal-write', limit: 12, windowMs: 10 * MINUTE },
} satisfies Record<string, RatePolicy>;

/** `/api/v1/workspaces/:workspaceId/service` — tickets, SLA policies and the knowledge base. */
export function createServiceModule(deps: ServiceDeps): ServiceModule {
  const access = new ServiceAccess(new PeopleAccess(deps.permissions), deps.permissions);
  const sla = new SlaService(deps.sql, access);
  const tickets = new TicketsService(deps.sql, access, sla);
  const knowledge = new KnowledgeService(deps.sql, access);
  const work = new ServiceWorkService(deps.sql, access, deps.permissions);
  const portal = new PortalService(deps.sql, access, sla);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('svc').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/dashboard', gate(S.dashboard, R), async (req, res) => res.json(await tickets.dashboard(actor(req), ws(req))));

  // ---- lookups
  r.get('/lookups/customers', gate(S.tickets, R), async (req, res) => res.json(await tickets.customers(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/contacts', gate(S.tickets, R), async (req, res) => res.json(await tickets.contacts(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/members', gate(S.tickets, R), async (req, res) => res.json(await tickets.members(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/items', gate(S.tickets, R), async (req, res) => res.json(await tickets.items(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/orders', gate(S.tickets, R), async (req, res) => res.json(await tickets.orders(actor(req), ws(req), parse(lookupQuery, req.query))));
  r.get('/lookups/policies', gate(S.tickets, R), async (req, res) => res.json(await sla.policies(actor(req), ws(req))));
  r.get('/lookups/projects', gate(S.tickets, R), async (req, res) =>
    res.json(await work.projects(actor(req), ws(req), typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) || undefined : undefined)));

  // ---- escalation and time
  r.post('/tickets/:id/escalate', gate(S.tickets, W), async (req, res) =>
    res.status(201).json(await work.escalate(actor(req), ws(req), id(req), parse(escalateBody, req.body))));
  r.post('/tickets/:id/time', gate(S.tickets, W), async (req, res) => res.status(201).json(await work.logTime(actor(req), ws(req), id(req), parse(timeBody, req.body))));
  r.delete('/tickets/:id/time/:entryId', gate(S.tickets, W), async (req, res) => res.json(await work.deleteTime(actor(req), ws(req), id(req), id(req, 'entryId'))));
  r.get('/billing', gate(S.billing, R), async (req, res) => res.json(await work.billing(actor(req), ws(req), parse(billingQuery, req.query))));
  r.post('/billing/invoices', gate(S.billing, U), async (req, res) => res.status(201).json(await work.invoice(actor(req), ws(req), parse(serviceInvoiceBody, req.body))));

  // ---- tickets
  r.get('/tickets', gate(S.tickets, R), async (req, res) => res.json(await tickets.tickets(actor(req), ws(req), parse(ticketListQuery, req.query))));
  r.post('/tickets', gate(S.tickets, W), async (req, res) => res.status(201).json(await tickets.create(actor(req), ws(req), parse(ticketBody, req.body))));
  r.get('/tickets/:id', gate(S.tickets, R), async (req, res) => res.json(await tickets.ticket(actor(req), ws(req), id(req))));
  r.patch('/tickets/:id', gate(S.tickets, W), async (req, res) => res.json(await tickets.update(actor(req), ws(req), id(req), parse(ticketPatch, req.body))));
  r.delete('/tickets/:id', gate(S.tickets, D), async (req, res) => res.json(await tickets.remove(actor(req), ws(req), id(req))));
  r.post('/tickets/:id/replies', gate(S.tickets, W), async (req, res) => {
    const body = parse(replyBody, req.body);
    const ticket = await tickets.reply(actor(req), ws(req), id(req), body);
    res.json(ticket);
  });
  r.post('/tickets/:id/status', gate(S.tickets, W), async (req, res) => {
    const ticket = await tickets.setStatus(actor(req), ws(req), id(req), parse(statusBody, req.body));
    res.json(ticket);
  });
  r.post('/tickets/:id/rating', gate(S.tickets, W), async (req, res) => res.json(await tickets.rate(actor(req), ws(req), id(req), parse(ratingBody, req.body))));
  r.post('/tickets/:id/articles', gate(S.tickets, W), async (req, res) =>
    res.json(await tickets.linkArticle(actor(req), ws(req), id(req), parse(articleLinkBody, req.body))));
  r.delete('/tickets/:id/articles/:articleId', gate(S.tickets, W), async (req, res) =>
    res.json(await tickets.unlinkArticle(actor(req), ws(req), id(req), id(req, 'articleId'))));

  // ---- SLA policies
  r.get('/slas', gate(S.slas, R), async (req, res) => res.json(await sla.policies(actor(req), ws(req), req.query)));
  r.post('/slas', gate(S.slas, W), async (req, res) => res.status(201).json(await sla.create(actor(req), ws(req), parse(policyBody, req.body))));
  r.patch('/slas/:id', gate(S.slas, U), async (req, res) => res.json(await sla.update(actor(req), ws(req), id(req), parse(policyPatch, req.body))));
  r.delete('/slas/:id', gate(S.slas, D), async (req, res) => res.json(await sla.remove(actor(req), ws(req), id(req))));

  // ---- knowledge base
  r.get('/articles', gate(S.knowledge, R), async (req, res) => res.json(await knowledge.articles(actor(req), ws(req), parse(articleListQuery, req.query))));
  r.post('/articles', gate(S.knowledge, W), async (req, res) => res.status(201).json(await knowledge.create(actor(req), ws(req), parse(articleBody, req.body))));
  r.get('/articles/:id', gate(S.knowledge, R), async (req, res) => res.json(await knowledge.article(actor(req), ws(req), id(req))));
  r.patch('/articles/:id', gate(S.knowledge, W), async (req, res) => res.json(await knowledge.update(actor(req), ws(req), id(req), parse(articlePatch, req.body))));
  r.delete('/articles/:id', gate(S.knowledge, D), async (req, res) => res.json(await knowledge.remove(actor(req), ws(req), id(req))));
  r.post('/articles/:id/feedback', gate(S.knowledge, R), async (req, res) =>
    res.json(await knowledge.feedback(actor(req), ws(req), id(req), parse(feedbackBody, req.body))));

  r.get('/portal', gate(S.portal, R), async (req, res) => res.json(await portal.settings(actor(req), ws(req))));
  r.put('/portal', gate(S.portal, U), async (req, res) => res.json(await portal.updateSettings(actor(req), ws(req), parse(portalSettingsBody, req.body))));



  const limiter =
    deps.redisUrl && process.env.RATE_LIMIT_BACKEND !== 'memory'
      ? new ObservedRateLimiter(new RedisRateLimiter(deps.redisUrl, new MemoryRateLimiter(), deps.logger), 'redis')
      : new ObservedRateLimiter(new MemoryRateLimiter(), 'memory');
  const view = rateLimit(limiter, { policy: POLICIES.view, key: rateKeys.ip });
  const write = rateLimit(limiter, { policy: POLICIES.write, key: rateKeys.ip });
  const pub = Router();
  const slugOf = (req: { params: { slug?: string } }) => parse(slugParam, req.params.slug);
  pub.get('/:slug', view, async (req, res) => res.json(await portal.publicHome(slugOf(req))));
  pub.get('/:slug/articles', view, async (req, res) => res.json(await portal.publicArticles(slugOf(req), parse(publicArticleQuery, req.query))));
  pub.get('/:slug/articles/:id', view, async (req, res) => res.json(await portal.publicArticle(slugOf(req), id(req))));
  pub.post('/:slug/articles/:id/feedback', view, write, async (req, res) =>
    res.json(await portal.publicFeedback(slugOf(req), id(req), parse(publicFeedbackBody, req.body))));
  pub.post('/:slug/tickets', view, write, async (req, res) =>
    res.status(201).json(await portal.publicCreateTicket(slugOf(req), parse(publicTicketBody, req.body))));
  pub.get('/:slug/tickets/:token', view, async (req, res) =>
    res.json(await portal.publicTicket(slugOf(req), parse(tokenParam, req.params.token))));
  pub.post('/:slug/tickets/:token/replies', view, write, async (req, res) =>
    res.json(await portal.publicReply(slugOf(req), parse(tokenParam, req.params.token), parse(publicReplyBody, req.body))));
  pub.post('/:slug/tickets/:token/rating', view, write, async (req, res) =>
    res.json(await portal.publicRate(slugOf(req), parse(tokenParam, req.params.token), parse(publicRatingBody, req.body))));

  return {
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/service', router: r },
      { path: '/api/v1/public/help', router: pub },
    ],
  };
}
