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
  discountBody,
  npsBody,
  packageBody,
  priceBookBody,
  templateBody,
  territoryBody,
  upsellBody,
  SuiteOperateService,
} from '../services/suite-operate.service.js';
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

export function createSuiteOperateRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { operate: SuiteOperateService; mounts: readonly { path: string; router: Router }[] } {
  const operate = new SuiteOperateService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const crm = Router({ mergeParams: true });
  crm.use(owned(['/price-books', '/packages', '/discounts', '/templates', '/territories', '/upsell', '/nps']));
  crm.use(deps.requireAuth.handler);
  crm.use(deps.requireProduct.require('crm').handler);
  crm.get('/price-books', gate('crm.products.price-books', AccessLevel.READ), async (req, res) => res.json(await operate.listPriceBooks(actor(req), ws(req))));
  crm.post('/price-books', gate('crm.products.price-books', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createPriceBook(actor(req), ws(req), parse(priceBookBody, req.body))));
  crm.post('/price-books/:bookId/activate', gate('crm.products.price-books', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.activatePriceBook(actor(req), ws(req), id(req, 'bookId'))));
  crm.get('/packages', gate('crm.products.packages', AccessLevel.READ), async (req, res) => res.json(await operate.listPackages(actor(req), ws(req))));
  crm.post('/packages', gate('crm.products.packages', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createPackage(actor(req), ws(req), parse(packageBody, req.body))));
  crm.post('/packages/:packageId/publish', gate('crm.products.packages', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.publishPackage(actor(req), ws(req), id(req, 'packageId'))));
  crm.get('/discounts', gate('crm.products.discounts', AccessLevel.READ), async (req, res) => res.json(await operate.listDiscounts(actor(req), ws(req))));
  crm.post('/discounts', gate('crm.products.discounts', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createDiscount(actor(req), ws(req), parse(discountBody, req.body))));
  crm.post('/discounts/:discountId/end', gate('crm.products.discounts', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.endDiscount(actor(req), ws(req), id(req, 'discountId'))));
  crm.get('/templates', gate('crm.communication.templates', AccessLevel.READ), async (req, res) => res.json(await operate.listTemplates(actor(req), ws(req))));
  crm.post('/templates', gate('crm.communication.templates', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createTemplate(actor(req), ws(req), parse(templateBody, req.body))));
  crm.post('/templates/:templateId/ready', gate('crm.communication.templates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.readyTemplate(actor(req), ws(req), id(req, 'templateId'))));
  crm.get('/territories', gate('crm.settings.territories', AccessLevel.READ), async (req, res) => res.json(await operate.listTerritories(actor(req), ws(req))));
  crm.post('/territories', gate('crm.settings.territories', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createTerritory(actor(req), ws(req), parse(territoryBody, req.body))));
  crm.post('/territories/:territoryId/archive', gate('crm.settings.territories', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.archiveTerritory(actor(req), ws(req), id(req, 'territoryId'))));
  crm.get('/upsell', gate('crm.success.upsell', AccessLevel.READ), async (req, res) => res.json(await operate.listUpsells(actor(req), ws(req))));
  crm.post('/upsell', gate('crm.success.upsell', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createUpsell(actor(req), ws(req), parse(upsellBody, req.body))));
  crm.post('/upsell/:upsellId/won', gate('crm.success.upsell', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.winUpsell(actor(req), ws(req), id(req, 'upsellId'))));
  crm.get('/nps', gate('crm.success.feedback', AccessLevel.READ), async (req, res) => res.json(await operate.listNps(actor(req), ws(req))));
  crm.post('/nps', gate('crm.success.feedback', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await operate.createNps(actor(req), ws(req), parse(npsBody, req.body))));
  crm.post('/nps/:npsId/close', gate('crm.success.feedback', AccessLevel.UPDATE), async (req, res) =>
    res.json(await operate.closeNps(actor(req), ws(req), id(req, 'npsId'))));

  return {
    operate,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: crm }
    ],
  };
}
