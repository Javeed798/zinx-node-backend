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
  bookingSlotsQuery,
  bookingTypeBody,
  envelopeBody,
  GrowthService,
  landingBody,
  publicBookBody,
  signBody,
  surveyBody,
  surveyRespondBody,
} from '../services/growth.service.js';
import { routeKit } from '../supply/routes/kit.js';

const SURVEYS = 'crm.marketing.surveys';
const BOOKINGS = 'crm.marketing.bookings';
const LANDINGS = 'crm.marketing.landing-pages';
const SIGN = 'crm.revenue.sign';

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
  const owned = ['/surveys', '/booking-types', '/bookings', '/landing-pages', '/envelopes'];
  r.use((req, _res, next) => {
    if (!owned.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  });
  r.use(deps.requireAuth.handler);
  r.use(deps.requireProduct.require('crm').handler);

  r.get('/surveys', gate(SURVEYS, AccessLevel.READ), async (req, res) => res.json(await growth.listSurveys(actor(req), ws(req))));
  r.post('/surveys', gate(SURVEYS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createSurvey(actor(req), ws(req), parse(surveyBody, req.body))));
  r.get('/surveys/:surveyId', gate(SURVEYS, AccessLevel.READ), async (req, res) =>
    res.json(await growth.getSurvey(actor(req), ws(req), id(req, 'surveyId'))));
  r.post('/surveys/:surveyId/live', gate(SURVEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.setSurveyStatus(actor(req), ws(req), id(req, 'surveyId'), 'live')));
  r.post('/surveys/:surveyId/close', gate(SURVEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.setSurveyStatus(actor(req), ws(req), id(req, 'surveyId'), 'closed')));

  r.get('/booking-types', gate(BOOKINGS, AccessLevel.READ), async (req, res) => res.json(await growth.listTypes(actor(req), ws(req))));
  r.post('/booking-types', gate(BOOKINGS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createType(actor(req), ws(req), parse(bookingTypeBody, req.body))));
  r.get('/bookings', gate(BOOKINGS, AccessLevel.READ), async (req, res) => res.json(await growth.listBookings(actor(req), ws(req))));
  r.post('/bookings/:bookingId/cancel', gate(BOOKINGS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.cancelBooking(actor(req), ws(req), id(req, 'bookingId'))));

  r.get('/landing-pages', gate(LANDINGS, AccessLevel.READ), async (req, res) => res.json(await growth.listLandings(actor(req), ws(req))));
  r.post('/landing-pages', gate(LANDINGS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createLanding(actor(req), ws(req), parse(landingBody, req.body))));
  r.post('/landing-pages/:pageId/publish', gate(LANDINGS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishLanding(actor(req), ws(req), id(req, 'pageId'), true)));
  r.post('/landing-pages/:pageId/unpublish', gate(LANDINGS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.publishLanding(actor(req), ws(req), id(req, 'pageId'), false)));

  r.get('/envelopes', gate(SIGN, AccessLevel.READ), async (req, res) => res.json(await growth.listEnvelopes(actor(req), ws(req))));
  r.post('/envelopes', gate(SIGN, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await growth.createEnvelope(actor(req), ws(req), parse(envelopeBody, req.body))));
  r.get('/envelopes/:envelopeId', gate(SIGN, AccessLevel.READ), async (req, res) =>
    res.json(await growth.getEnvelope(actor(req), ws(req), id(req, 'envelopeId'))));
  r.post('/envelopes/:envelopeId/send', gate(SIGN, AccessLevel.UPDATE), async (req, res) =>
    res.json(await growth.sendEnvelope(actor(req), ws(req), id(req, 'envelopeId'))));

  const pub = Router();
  pub.get('/surveys/:token', async (req, res) => res.json(await growth.publicSurvey(String(req.params.token ?? ''))));
  pub.post('/surveys/:token', async (req, res) =>
    res.status(201).json(await growth.submitSurvey(String(req.params.token ?? ''), parse(surveyRespondBody, req.body))));
  pub.get('/book/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicType(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/book/:workspaceId/:slug/slots', async (req, res) => {
    const query = parse(bookingSlotsQuery, req.query);
    res.json(await growth.publicSlots(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), query.date));
  });
  pub.post('/book/:workspaceId/:slug', async (req, res) =>
    res.status(201).json(await growth.publicBook(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''), parse(publicBookBody, req.body))));
  pub.get('/pages/:workspaceId/:slug', async (req, res) =>
    res.json(await growth.publicLanding(String(req.params.workspaceId ?? ''), String(req.params.slug ?? ''))));
  pub.get('/sign/:token', async (req, res) => res.json(await growth.publicSign(String(req.params.token ?? ''))));
  pub.post('/sign/:token', async (req, res) =>
    res.json(await growth.submitSign(String(req.params.token ?? ''), parse(signBody, req.body))));

  return {
    growth,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/crm', router: r },
      { path: '/api/v1/public/growth', router: pub },
    ],
  };
}
