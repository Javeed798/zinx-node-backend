import { type Request, type RequestHandler, Router } from 'express';
import { passThrough } from '../../platform/http/idempotency.js';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { parsePatch } from './patch.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { actorOf } from '../../http/actor.js';
import { optionalPageFields } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { RecruitAnalyticsService } from '../analytics.service.js';
import type { CandidateAuthService } from '../careers/candidate-auth.service.js';
import type { CommsLogService } from '../comms-log.service.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { FeedbackService } from '../feedback.service.js';
import type { OffersService } from '../offers.service.js';
import { analyticsQuery, decisionBody, emailBody, exportQuery, feedbackBody, hireBody, offerBody, offerPatchBody } from '../schemas.js';

const uuid = z.string().uuid();
const mineQuery = z.object({ applicationId: uuid, interviewId: uuid.optional() });
const offerListQuery = z.object({
  status: z.string().max(40).optional(),
  jobId: uuid.optional(),
  applicationId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  awaitingMe: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  ...optionalPageFields,
});
const respondBody = z.object({
  decision: z.enum(['accept', 'decline']),
  signature: z.string().trim().max(200).nullable().optional(),
  reason: z.string().trim().max(2000).nullable().optional(),
});
const commsQuery = z.object({
  applicationId: uuid.optional(),
  candidateId: uuid.optional(),
  category: z.string().max(60).optional(),
  status: z.string().max(30).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
const settingsBody = z.object({
  recordingRetentionDays: z.number().int().min(1).max(3650).optional(),
  waitingRoom: z.boolean().optional(),
  allowRecording: z.boolean().optional(),
  feedbackDueHours: z.number().int().min(1).max(720).optional(),
  hideFeedbackUntilSubmitted: z.boolean().optional(),
  offerApprovalRequired: z.boolean().optional(),
  smsEnabled: z.boolean().optional(),
  comms: z
    .object({
      replyTo: z.string().email().max(200).nullable().optional(),
      fromName: z.string().trim().max(120).regex(/^[^\r\n<>"]*$/, 'Use plain text without quotes or angle brackets').nullable().optional(),
      signature: z.string().max(4000).nullable().optional(),
      autoAcknowledge: z.boolean().optional(),
      quietHours: z.object({ start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) }).nullable().optional(),
    })
    .optional(),
});

export function createHiringRouter(deps: {
  permit: RequirePermissionFactory;
  feedback: FeedbackService;
  offers: OffersService;
  commsLog: CommsLogService;
  analytics: RecruitAnalyticsService;
  idempotent?: RequestHandler;
}): Router {
  const r = Router({ mergeParams: true });
  const S = RECRUIT_SLUGS;
  const gate = (slug: string, level: number) => deps.permit.require(slug, level).handler;
  const base = '/recruit';
  const { feedback, offers, commsLog, analytics } = deps;
  const once = deps.idempotent ?? passThrough;

  // Feedback / scorecards — row-level rules (panel membership, blind review) live in the service.
  r.get(`${base}/feedback/mine`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    const q = parse(mineQuery, req.query);
    res.json(await feedback.mine(actorOf(req), workspaceParam(req), q.applicationId, q.interviewId ?? null));
  });
  r.get(`${base}/feedback/pending`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await feedback.pending(actorOf(req), workspaceParam(req)));
  });
  r.put(`${base}/feedback`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await feedback.save(actorOf(req), workspaceParam(req), parse(feedbackBody, req.body)));
  });
  r.delete(`${base}/feedback/:id`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    await feedback.remove(actorOf(req), workspaceParam(req), idParam(req));
    res.status(204).end();
  });
  r.get(`${base}/applications/:id/feedback`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await feedback.report(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // Offers
  const offersRead = gate(S.offers, AccessLevel.READ);
  const offersWrite = gate(S.offers, AccessLevel.WRITE);
  r.get(`${base}/offers`, offersRead, async (req, res) => {
    res.json(await offers.list(actorOf(req), workspaceParam(req), parse(offerListQuery, req.query)));
  });
  r.post(`${base}/offers`, offersWrite, async (req, res) => {
    res.status(201).json(await offers.create(actorOf(req), workspaceParam(req), parse(offerBody, req.body)));
  });
  r.get(`${base}/offers/:id`, offersRead, async (req, res) => {
    res.json(await offers.get(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/offers/:id`, offersWrite, async (req, res) => {
    res.json(await offers.update(actorOf(req), workspaceParam(req), idParam(req), parsePatch(offerPatchBody, req.body)));
  });
  r.get(`${base}/offers/:id/letter`, offersRead, async (req, res) => {
    res.json(await offers.letter(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/offers/:id/submit`, offersWrite, async (req, res) => {
    res.json(await offers.submit(actorOf(req), workspaceParam(req), idParam(req)));
  });
  // Approvers may hold only READ on offers; the service checks they are a listed approver.
  r.post(`${base}/offers/:id/approve`, offersRead, async (req, res) => {
    res.json(await offers.decide(actorOf(req), workspaceParam(req), idParam(req), 'approve', parse(decisionBody, req.body ?? {})));
  });
  r.post(`${base}/offers/:id/reject`, offersRead, async (req, res) => {
    res.json(await offers.decide(actorOf(req), workspaceParam(req), idParam(req), 'reject', parse(decisionBody, req.body ?? {})));
  });
  r.post(`${base}/offers/:id/send`, offersWrite, once, async (req, res) => {
    res.json(await offers.send(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/offers/:id/withdraw`, offersWrite, async (req, res) => {
    res.json(await offers.withdraw(actorOf(req), workspaceParam(req), idParam(req), parse(decisionBody, req.body ?? {})));
  });
  r.post(`${base}/applications/:id/hire`, offersWrite, once, async (req, res) => {
    res.status(201).json(await offers.hire(actorOf(req), workspaceParam(req), idParam(req), parse(hireBody, req.body ?? {})));
  });

  // Communications
  r.get(`${base}/communications`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await commsLog.list(actorOf(req), workspaceParam(req), parse(commsQuery, req.query)));
  });
  r.post(`${base}/communications`, gate(S.candidates, AccessLevel.WRITE), once, async (req, res) => {
    res.status(201).json(await commsLog.send(actorOf(req), workspaceParam(req), parse(emailBody, req.body)));
  });
  r.post(`${base}/communications/:id/retry`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await commsLog.retry(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // Workspace recruiting settings
  r.get(`${base}/workspace-settings`, gate(S.settings, AccessLevel.READ), async (req, res) => {
    res.json(await commsLog.settings(actorOf(req), workspaceParam(req)));
  });
  r.put(`${base}/workspace-settings`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await commsLog.updateSettings(actorOf(req), workspaceParam(req), parse(settingsBody, req.body)));
  });

  // Dashboard & analytics
  r.get(`${base}/dashboard`, gate(S.dashboard, AccessLevel.READ), async (req, res) => {
    res.json(await analytics.dashboard(actorOf(req), workspaceParam(req)));
  });
  r.get(`${base}/analytics`, gate(S.analytics, AccessLevel.READ), async (req, res) => {
    res.json(await analytics.analytics(actorOf(req), workspaceParam(req), parse(analyticsQuery, req.query)));
  });
  r.get(`${base}/analytics/performance`, gate(S.analytics, AccessLevel.READ), async (req, res) => {
    res.json(await analytics.performance(actorOf(req), workspaceParam(req), parse(analyticsQuery, req.query)));
  });
  r.get(`${base}/analytics/export`, gate(S.analytics, AccessLevel.READ), async (req, res) => {
    const file = await analytics.export(actorOf(req), workspaceParam(req), parse(exportQuery, req.query));
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.body);
  });

  return r;
}

export function createOffersPublicRouter(deps: { offers: OffersService; auth: CandidateAuthService; idempotent?: RequestHandler }): Router {
  const once = deps.idempotent ?? passThrough;
  const r = Router();
  const token = (req: Request) => {
    const value = String(req.params.token ?? '');
    if (!/^[a-f0-9]{64}$/.test(value)) throw new NotFoundError('Offer');
    return value;
  };
  const meta = (req: Request) => ({ ip: req.ip ?? null, userAgent: req.get('user-agent')?.slice(0, 500) ?? null });

  r.get('/offer/:token', async (req, res) => {
    res.json(await deps.offers.candidateOffer({ token: token(req) }));
  });
  r.post('/offer/:token/respond', once, async (req, res) => {
    res.json(await deps.offers.respond({ token: token(req) }, parse(respondBody, req.body), meta(req)));
  });
  r.get('/me/offers', deps.auth.required, async (req, res) => {
    res.json(await deps.offers.candidateOffers(req.candidate?.accountId ?? ''));
  });
  r.get('/me/offers/:id', deps.auth.required, async (req, res) => {
    res.json(await deps.offers.candidateOffer({ offerId: parseUuidParam(req.params.id), accountId: req.candidate?.accountId ?? '' }));
  });
  r.post('/me/offers/:id/respond', deps.auth.required, once, async (req, res) => {
    res.json(await deps.offers.respond({ offerId: parseUuidParam(req.params.id), accountId: req.candidate?.accountId ?? '' }, parse(respondBody, req.body), meta(req)));
  });
  return r;
}
