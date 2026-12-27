import { Router } from 'express';

import { parse } from '../controllers/people/leave-parse.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';
import {
  CrmMarketingService,
  emailCampaignBody,
  emailCampaignPatch,
  enrollBody,
  journeyBody,
  journeyPatch,
  listQuery,
  scheduleBody,
  unsubToken,
} from '../services/crm-marketing.service.js';
import { routeKit } from '../supply/routes/kit.js';

const CAMPAIGNS = 'crm.marketing.email-campaigns';
const JOURNEYS = 'crm.marketing.journeys';

export function createCrmMarketingRouters(deps: {
  marketing: CrmMarketingService;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): readonly { path: string; router: Router }[] {
  const { gate, actor, ws, id } = routeKit(deps.permit);
  const r = Router({ mergeParams: true });
  const owned = ['/email-campaigns', '/journeys', '/marketing/dispatch'];
  r.use((req, _res, next) => {
    if (!owned.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  });
  r.use(deps.requireAuth.handler);
  r.use(deps.requireProduct.require('crm').handler);

  r.get('/email-campaigns', gate(CAMPAIGNS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.listCampaigns(actor(req), ws(req), parse(listQuery, req.query))));
  r.post('/email-campaigns', gate(CAMPAIGNS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await deps.marketing.createCampaign(actor(req), ws(req), parse(emailCampaignBody, req.body))));
  r.get('/email-campaigns/:campaignId', gate(CAMPAIGNS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.getCampaign(actor(req), ws(req), id(req, 'campaignId'))));
  r.patch('/email-campaigns/:campaignId', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.updateCampaign(actor(req), ws(req), id(req, 'campaignId'), parse(emailCampaignPatch, req.body))));
  r.post('/email-campaigns/:campaignId/send', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.sendCampaign(actor(req), ws(req), id(req, 'campaignId'))));
  r.post('/email-campaigns/:campaignId/schedule', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.scheduleCampaign(actor(req), ws(req), id(req, 'campaignId'), parse(scheduleBody, req.body).scheduledAt)));
  r.post('/email-campaigns/:campaignId/pause', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.pauseCampaign(actor(req), ws(req), id(req, 'campaignId'))));
  r.post('/email-campaigns/:campaignId/resume', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.resumeCampaign(actor(req), ws(req), id(req, 'campaignId'))));
  r.get('/email-campaigns/:campaignId/recipients', gate(CAMPAIGNS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.listRecipients(actor(req), ws(req), id(req, 'campaignId'), parse(listQuery, req.query))));

  r.get('/journeys', gate(JOURNEYS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.listJourneys(actor(req), ws(req), parse(listQuery, req.query))));
  r.post('/journeys', gate(JOURNEYS, AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await deps.marketing.createJourney(actor(req), ws(req), parse(journeyBody, req.body))));
  r.get('/journeys/:journeyId', gate(JOURNEYS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.getJourney(actor(req), ws(req), id(req, 'journeyId'))));
  r.patch('/journeys/:journeyId', gate(JOURNEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.updateJourney(actor(req), ws(req), id(req, 'journeyId'), parse(journeyPatch, req.body))));
  r.post('/journeys/:journeyId/activate', gate(JOURNEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.setJourneyStatus(actor(req), ws(req), id(req, 'journeyId'), 'active')));
  r.post('/journeys/:journeyId/pause', gate(JOURNEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.setJourneyStatus(actor(req), ws(req), id(req, 'journeyId'), 'paused')));
  r.post('/journeys/:journeyId/archive', gate(JOURNEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.setJourneyStatus(actor(req), ws(req), id(req, 'journeyId'), 'archived')));
  r.post('/journeys/:journeyId/enroll', gate(JOURNEYS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.enrollJourney(actor(req), ws(req), id(req, 'journeyId'), parse(enrollBody, req.body).listId)));
  r.get('/journeys/:journeyId/enrollments', gate(JOURNEYS, AccessLevel.READ), async (req, res) =>
    res.json(await deps.marketing.listEnrollments(actor(req), ws(req), id(req, 'journeyId'), parse(listQuery, req.query))));
  r.post('/marketing/dispatch', gate(CAMPAIGNS, AccessLevel.UPDATE), async (req, res) =>
    res.json(await deps.marketing.dispatch(actor(req), ws(req))));

  const pub = Router();
  pub.get('/unsubscribe/:token', async (req, res) =>
    res.json(await deps.marketing.publicUnsubscribe(parse(unsubToken, req.params.token))));
  pub.post('/unsubscribe/:token', async (req, res) =>
    res.json(await deps.marketing.confirmUnsubscribe(parse(unsubToken, req.params.token))));

  return [
    { path: '/api/v1/workspaces/:workspaceId/crm', router: r },
    { path: '/api/v1/public/marketing', router: pub },
  ];
}
