import { type Request, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { CandidateAuthService } from '../careers/candidate-auth.service.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { SchedulingService } from '../scheduling/scheduling.service.js';
import { availabilityBody, busyBody, cancelBody, interviewBody, interviewListQuery, pickSlotBody, rescheduleBody, schedulingLinkBody, slotQuery } from '../schemas.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const teamQuery = z.object({ userIds: z.string().min(1), from: isoDate, to: isoDate, timezone: z.string().max(64).default('UTC') });
const conflictBody = z.object({
  startsAt: z.string().datetime({ offset: true }),
  durationMinutes: z.number().int().min(10).max(480),
  interviewerIds: z.array(z.string().uuid()).min(1).max(20),
  applicationId: z.string().uuid().optional(),
  excludeInterviewId: z.string().uuid().optional(),
});
const statusBody = z.object({ status: z.enum(['completed', 'no_show', 'scheduled']) });
const patchBody = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(10000).nullable().optional(),
  location: z.string().max(300).nullable().optional(),
  type: z.string().max(40).optional(),
  format: z.enum(['video', 'phone', 'onsite']).optional(),
  interviewers: z.array(z.object({ userId: z.string().uuid(), role: z.enum(['lead', 'interviewer', 'shadow', 'observer']) })).max(20).optional(),
  codingEnabled: z.boolean().optional(),
  codingQuestionIds: z.array(z.string().uuid()).max(10).optional(),
  recordingEnabled: z.boolean().optional(),
  allowReschedule: z.boolean().optional(),
  scorecard: z.array(z.object({ id: z.string().max(40), label: z.string().max(120), description: z.string().max(500).nullable().optional(), weight: z.number().min(0).max(10) })).max(30).optional(),
});

export function createSchedulingRouter(deps: { permit: RequirePermissionFactory; scheduling: SchedulingService }): Router {
  const r = Router({ mergeParams: true });
  const S = RECRUIT_SLUGS;
  const read = deps.permit.require(S.interviews, AccessLevel.READ).handler;
  const write = deps.permit.require(S.interviews, AccessLevel.WRITE).handler;
  const svc = deps.scheduling;
  const base = '/recruit';

  r.get(`${base}/interviews`, read, async (req, res) => {
    res.json(await svc.list(actorOf(req), workspaceParam(req), parse(interviewListQuery, req.query)));
  });
  r.post(`${base}/interviews`, write, async (req, res) => {
    res.status(201).json(await svc.create(actorOf(req), workspaceParam(req), parse(interviewBody, req.body)));
  });
  r.post(`${base}/interviews/conflicts`, read, async (req, res) => {
    res.json(await svc.conflicts(actorOf(req), workspaceParam(req), parse(conflictBody, req.body)));
  });
  r.get(`${base}/interviews/:id`, read, async (req, res) => {
    res.json(await svc.get(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/interviews/:id`, read, async (req, res) => {
    res.json(await svc.update(actorOf(req), workspaceParam(req), idParam(req), parse(patchBody, req.body)));
  });
  r.post(`${base}/interviews/:id/reschedule`, read, async (req, res) => {
    res.json(await svc.reschedule(actorOf(req), workspaceParam(req), idParam(req), parse(rescheduleBody, req.body)));
  });
  r.post(`${base}/interviews/:id/cancel`, read, async (req, res) => {
    res.json(await svc.cancel(actorOf(req), workspaceParam(req), idParam(req), parse(cancelBody, req.body ?? {})));
  });
  r.post(`${base}/interviews/:id/status`, read, async (req, res) => {
    res.json(await svc.setStatus(actorOf(req), workspaceParam(req), idParam(req), parse(statusBody, req.body).status));
  });
  r.get(`${base}/interviews/:id/invite.ics`, read, async (req, res) => {
    const ics = await svc.ics(actorOf(req), workspaceParam(req), idParam(req));
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="interview.ics"');
    res.send(ics);
  });

  r.get(`${base}/scheduling/slots`, read, async (req, res) => {
    res.json(await svc.slots(actorOf(req), workspaceParam(req), parse(slotQuery, req.query)));
  });
  r.get(`${base}/scheduling/team`, read, async (req, res) => {
    const q = parse(teamQuery, req.query);
    res.json(await svc.teamAvailability(actorOf(req), workspaceParam(req), q.userIds.split(','), q.from, q.to, q.timezone));
  });
  r.get(`${base}/availability/me`, read, async (req, res) => {
    res.json(await svc.myAvailability(actorOf(req), workspaceParam(req)));
  });
  r.put(`${base}/availability/me`, read, async (req, res) => {
    res.json(await svc.setAvailability(actorOf(req), workspaceParam(req), parse(availabilityBody, req.body)));
  });
  r.post(`${base}/availability/busy`, read, async (req, res) => {
    res.status(201).json(await svc.addBusy(actorOf(req), workspaceParam(req), parse(busyBody, req.body)));
  });
  r.delete(`${base}/availability/busy/:id`, read, async (req, res) => {
    res.json(await svc.removeBusy(actorOf(req), workspaceParam(req), idParam(req)));
  });

  r.post(`${base}/scheduling-links`, write, async (req, res) => {
    res.status(201).json(await svc.createLink(actorOf(req), workspaceParam(req), parse(schedulingLinkBody, req.body)));
  });
  r.get(`${base}/applications/:id/scheduling-links`, read, async (req, res) => {
    res.json(await svc.links(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.delete(`${base}/scheduling-links/:id`, write, async (req, res) => {
    res.json(await svc.revokeLink(actorOf(req), workspaceParam(req), idParam(req)));
  });
  return r;
}

/** Mounted at `/api/v1/careers` ahead of the careers router: tokenised self-scheduling + candidate join links. */
export function createSchedulingPublicRouter(deps: { scheduling: SchedulingService; auth: CandidateAuthService }): Router {
  const r = Router();
  const token = (req: Request) => {
    const value = String(req.params.token ?? '');
    if (!/^[a-f0-9]{64}$/.test(value)) throw new NotFoundError('Scheduling link');
    return value;
  };
  r.get('/schedule/:token', async (req, res) => {
    res.json(await deps.scheduling.publicLink({ token: token(req) }));
  });
  r.post('/schedule/:token/pick', async (req, res) => {
    res.json(await deps.scheduling.pickSlot({ token: token(req) }, parse(pickSlotBody, req.body).startsAt));
  });
  r.get('/me/scheduling/:id', deps.auth.required, async (req, res) => {
    res.json(await deps.scheduling.publicLink({ linkId: parseUuidParam(req.params.id), accountId: req.candidate?.accountId }));
  });
  r.post('/me/scheduling/:id/pick', deps.auth.required, async (req, res) => {
    res.json(await deps.scheduling.pickSlot({ linkId: parseUuidParam(req.params.id), accountId: req.candidate?.accountId }, parse(pickSlotBody, req.body).startsAt));
  });
  r.get('/me/interviews/:id/join', deps.auth.required, async (req, res) => {
    res.json(await deps.scheduling.candidateJoinLink(req.candidate?.accountId ?? '', parseUuidParam(req.params.id)));
  });
  return r;
}
