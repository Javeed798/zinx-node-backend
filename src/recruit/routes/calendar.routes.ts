import { Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { CalendarSyncService } from '../calendar/calendar-sync.service.js';
import { RECRUIT_SLUGS } from '../common.js';

const connectBody = z.object({ provider: z.enum(['google', 'microsoft']), returnTo: z.string().max(500).nullable().optional() });
const updateBody = z.object({ syncBusy: z.boolean().optional(), pushEvents: z.boolean().optional() });
const callbackQuery = z.object({
  code: z.string().max(4000).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});

/** Each user manages only their own calendar connections; READ on interviews is enough. */
export function createCalendarRouter(deps: { permit: RequirePermissionFactory; calendar: CalendarSyncService }): Router {
  const r = Router({ mergeParams: true });
  const read = deps.permit.require(RECRUIT_SLUGS.interviews, AccessLevel.READ).handler;
  const base = '/recruit/calendar';
  const svc = deps.calendar;

  r.get(base, read, async (req, res) => {
    res.json(await svc.overview(actorOf(req), workspaceParam(req)));
  });
  r.post(`${base}/connect`, read, async (req, res) => {
    res.json(await svc.connect(actorOf(req), workspaceParam(req), parse(connectBody, req.body)));
  });
  r.patch(`${base}/connections/:id`, read, async (req, res) => {
    res.json(await svc.update(actorOf(req), workspaceParam(req), idParam(req), parse(updateBody, req.body)));
  });
  r.post(`${base}/connections/:id/sync`, read, async (req, res) => {
    res.json(await svc.syncNow(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.delete(`${base}/connections/:id`, read, async (req, res) => {
    res.json(await svc.disconnect(actorOf(req), workspaceParam(req), idParam(req)));
  });
  return r;
}

/** Mounted at `/api/v1/integrations/calendar`: the OAuth redirect URI registered with each provider. */
export function createCalendarCallbackRouter(deps: { calendar: CalendarSyncService }): Router {
  const r = Router();
  r.get('/:provider/callback', async (req, res) => {
    const query = callbackQuery.safeParse(req.query);
    const target = await deps.calendar.completeConnect(String(req.params.provider), query.success ? query.data : {});
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.redirect(303, target);
  });
  return r;
}
