import { type Request, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { RecruitPrivacyService } from '../privacy/privacy.service.js';
import { parsePatch } from './patch.js';

const eraseBody = z.object({ reason: z.string().trim().max(500).default('') });
const declineBody = z.object({ reason: z.string().trim().min(10).max(1000) });
const portalRequestBody = z.object({ applicationId: z.string().uuid(), reason: z.string().trim().max(500).default('') });
const requestsQuery = z.object({ status: z.enum(['pending', 'completed', 'declined', 'cancelled']).optional() });
export const privacyPolicyBody = z.object({
  candidateRetentionMonths: z.number().int().min(3).max(120).nullable(),
  privacyRequestDays: z.number().int().min(1).max(90),
});

function download(res: import('express').Response, name: string, data: unknown) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.json(data);
}

export function createPrivacyRouter(deps: { permit: RequirePermissionFactory; privacy: RecruitPrivacyService }): Router {
  const r = Router({ mergeParams: true });
  const { privacy } = deps;
  const gate = (slug: string, level: number) => deps.permit.require(slug, level).handler;
  const S = RECRUIT_SLUGS;

  r.get('/recruit/privacy/data-map', gate(S.settings, AccessLevel.READ), (_req, res) => {
    res.json(privacy.dataMap());
  });
  r.get('/recruit/privacy/policy', gate(S.settings, AccessLevel.READ), async (req, res) => {
    res.json(await privacy.policy(actorOf(req), workspaceParam(req)));
  });
  r.patch('/recruit/privacy/policy', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await privacy.updatePolicy(actorOf(req), workspaceParam(req), parsePatch(privacyPolicyBody.partial(), req.body)));
  });
  r.get('/recruit/privacy/requests', gate(S.settings, AccessLevel.READ), async (req, res) => {
    res.json(await privacy.requests(actorOf(req), workspaceParam(req), parse(requestsQuery, req.query).status));
  });
  r.post('/recruit/privacy/requests/:id/complete', gate(S.candidates, AccessLevel.DELETE), async (req, res) => {
    res.json(await privacy.completeRequest(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post('/recruit/privacy/requests/:id/decline', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await privacy.declineRequest(actorOf(req), workspaceParam(req), idParam(req), parse(declineBody, req.body).reason));
  });
  r.get('/recruit/candidates/:id/privacy/export', gate(S.candidates, AccessLevel.UPDATE), async (req: Request, res) => {
    const id = idParam(req);
    download(res, `candidate-${id}.json`, await privacy.exportCandidate(actorOf(req), workspaceParam(req), id));
  });
  r.post('/recruit/candidates/:id/privacy/erase', gate(S.candidates, AccessLevel.DELETE), async (req, res) => {
    res.json(await privacy.eraseCandidate(actorOf(req), workspaceParam(req), idParam(req), parse(eraseBody, req.body).reason));
  });

  return r;
}

/** Candidate-portal endpoints; mounted under the signed-in `/careers/me` router. */
export function createPortalPrivacyRouter(deps: { privacy: RecruitPrivacyService }): Router {
  const r = Router();
  const accountOf = (req: Request) => (req.candidate as { accountId: string }).accountId;
  r.get('/privacy/export', async (req, res) => {
    download(res, 'my-careers-data.json', await deps.privacy.exportAccount(accountOf(req)));
  });
  r.get('/privacy/requests', async (req, res) => {
    res.json(await deps.privacy.myRequests(accountOf(req)));
  });
  r.post('/privacy/requests', async (req, res) => {
    const body = parse(portalRequestBody, req.body);
    res.status(201).json(await deps.privacy.requestErasure(accountOf(req), body.applicationId, body.reason));
  });
  return r;
}
