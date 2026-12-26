import { Router } from 'express';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import { webhookBody, webhookDeliveriesQuery } from '../schemas.js';
import type { RecruitWebhooksService } from '../webhooks.service.js';
import { parsePatch } from './patch.js';

export function createWebhooksRouter(deps: { permit: RequirePermissionFactory; webhooks: RecruitWebhooksService }): Router {
  const r = Router({ mergeParams: true });
  const { webhooks } = deps;
  const base = '/recruit/webhooks';
  const read = deps.permit.require(RECRUIT_SLUGS.settings, AccessLevel.READ).handler;
  const update = deps.permit.require(RECRUIT_SLUGS.settings, AccessLevel.UPDATE).handler;
  const remove = deps.permit.require(RECRUIT_SLUGS.settings, AccessLevel.DELETE).handler;

  r.get(`${base}/catalog`, read, (_req, res) => {
    res.json(webhooks.catalog());
  });
  r.get(base, read, async (req, res) => {
    res.json(await webhooks.list(actorOf(req), workspaceParam(req)));
  });
  r.post(base, update, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(await webhooks.create(actorOf(req), workspaceParam(req), parse(webhookBody, req.body)));
  });
  r.patch(`${base}/:id`, update, async (req, res) => {
    res.json(await webhooks.update(actorOf(req), workspaceParam(req), idParam(req), parsePatch(webhookBody.partial(), req.body)));
  });
  r.delete(`${base}/:id`, remove, async (req, res) => {
    res.json(await webhooks.remove(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/:id/rotate-secret`, update, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await webhooks.rotateSecret(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/:id/test`, update, async (req, res) => {
    res.status(202).json(await webhooks.test(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.get(`${base}/:id/deliveries`, read, async (req, res) => {
    res.json(await webhooks.deliveries(actorOf(req), workspaceParam(req), idParam(req), parse(webhookDeliveriesQuery, req.query)));
  });
  r.post(`${base}/deliveries/:id/redeliver`, update, async (req, res) => {
    res.status(202).json(await webhooks.redeliver(actorOf(req), workspaceParam(req), idParam(req)));
  });

  return r;
}
