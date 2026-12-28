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
  GrowthService,
  landingBody
} from '../services/growth.service.js';
import { routeKit } from '../supply/routes/kit.js';

const LANDINGS = 'crm.marketing.landing-pages';

export function createGrowthRouters(deps: {
  orm: DataSource;
  logger: Logger;
  frontendUrl: string;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { growth: GrowthService; mounts: readonly { path: string; router: Router }[] } {
  const growth = new GrowthService(new OrmUnitOfWork(deps.orm, deps.logger), deps.frontendUrl);
  const { gate, actor, ws, id } = routeKit(deps.permit);
  const r = Router({ mergeParams: true });
  const owned = ['/landing-pages'];
  r.use((req, _res, next) => {
    if (!owned.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  });
  r.use(deps.requireAuth.handler);
  r.use(deps.requireProduct.require('crm').handler);

  r.get('/landing-pages', gate(LANDINGS, AccessLevel.READ), async (req, res) => res.json(await growth.listLandings(actor(req), ws(req))));
  r.post('/landing-pages', gate(LANDINGS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createLanding(actor(req), ws(req), parse(landingBody, req.body))));
  r.post('/landing-pages/:pageId/publish', gate(LANDINGS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishLanding(actor(req), ws(req), id(req, 'pageId'), true)));
  r.post('/landing-pages/:pageId/unpublish', gate(LANDINGS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishLanding(actor(req), ws(req), id(req, 'pageId'), false)));

  const pub = Router();
  pub.get('/pages/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicLanding(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));

  return {
    growth,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: r },
      { path: '/api/v1/public/growth', router: pub },
    ],
  };
}
