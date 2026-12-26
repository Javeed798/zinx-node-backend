import { type Request, type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { BlindReview } from '../programs/blind-review.js';
import type { ChecksService } from '../programs/checks.service.js';
import type { DiversityService } from '../programs/diversity.service.js';
import type { ProgramsSettingsService } from '../programs/programs-settings.service.js';
import {
  adjudicateBody,
  backgroundRequestBody,
  backgroundUpdateBody,
  bonusBody,
  careersTrackBody,
  consentBody,
  daysQuery,
  enrollBody,
  poolBody,
  poolMembersBody,
  poolMembersQuery,
  programsPatchBody,
  referenceAnswerBody,
  referenceRequestBody,
  referralBody,
  referralLinkBody,
  referralListQuery,
  requisitionBody,
  requisitionDecisionBody,
  requisitionJobBody,
  requisitionListQuery,
  requisitionPatchBody,
  requisitionStatusBody,
  requisitionSubmitBody,
  revealBody,
  selfIdBody,
  sequenceBody,
  sequencePatchBody,
  slaPolicyBody,
  slaBreachQuery,
  smartCriteria,
  sourceCostBody,
  surveyAnswerBody,
  surveyBody,
} from '../programs/programs.schemas.js';
import type { ReferralsService } from '../programs/referrals.service.js';
import type { RequisitionsService } from '../programs/requisitions.service.js';
import type { SlaService } from '../programs/sla.service.js';
import type { SurveysService } from '../programs/surveys.service.js';
import type { TalentService } from '../programs/talent.service.js';
import type { TrackingService } from '../programs/tracking.service.js';
import { TRANSPARENT_GIF } from '../programs/mail-tracking.js';
import { parsePatch } from './patch.js';

export type ProgramServices = {
  settings: ProgramsSettingsService;
  requisitions: RequisitionsService;
  referrals: ReferralsService;
  talent: TalentService;
  sla: SlaService;
  surveys: SurveysService;
  diversity: DiversityService;
  checks: ChecksService;
  blind: BlindReview;
  tracking: TrackingService;
};

const sequencesQuery = z.object({ poolId: z.string().uuid().optional() });

/**
 * Staff endpoints for hiring programs, under `/api/v1/workspaces/:workspaceId/people`.
 * Route gates are coarse (module visibility); each service enforces the exact level and row scope.
 */
export function createProgramsRouter(deps: { permit: RequirePermissionFactory } & ProgramServices): Router {
  const r = Router({ mergeParams: true });
  const gate = (slug: string, level: number) => deps.permit.require(slug, level).handler;
  const S = RECRUIT_SLUGS;
  const ctx = (req: Request) => [actorOf(req), workspaceParam(req)] as const;

  // --- Program settings ----------------------------------------------------------------------
  r.get('/recruit/programs/settings', gate(S.settings, AccessLevel.READ), async (req, res) => {
    res.json(await deps.settings.get(...ctx(req)));
  });
  r.patch('/recruit/programs/settings', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.settings.update(...ctx(req), parse(programsPatchBody, req.body)));
  });

  // --- Requisitions & headcount plan ---------------------------------------------------------
  const req_ = gate(S.requisitions, AccessLevel.READ);
  r.get('/recruit/requisitions', req_, async (req, res) => {
    res.json(await deps.requisitions.list(...ctx(req), parse(requisitionListQuery, req.query)));
  });
  r.get('/recruit/requisitions/plan', req_, async (req, res) => {
    res.json(await deps.requisitions.plan(...ctx(req)));
  });
  r.post('/recruit/requisitions', gate(S.requisitions, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await deps.requisitions.create(...ctx(req), parse(requisitionBody, req.body)));
  });
  r.get('/recruit/requisitions/:id', req_, async (req, res) => {
    res.json(await deps.requisitions.get(...ctx(req), idParam(req)));
  });
  r.patch('/recruit/requisitions/:id', gate(S.requisitions, AccessLevel.WRITE), async (req, res) => {
    res.json(await deps.requisitions.update(...ctx(req), idParam(req), parsePatch(requisitionPatchBody, req.body)));
  });
  r.post('/recruit/requisitions/:id/submit', gate(S.requisitions, AccessLevel.WRITE), async (req, res) => {
    res.json(await deps.requisitions.submit(...ctx(req), idParam(req), parse(requisitionSubmitBody, req.body ?? {}).approverIds));
  });
  // Approvers may hold only READ on the module; the service checks they are the pending approver.
  r.post('/recruit/requisitions/:id/decision', req_, async (req, res) => {
    res.json(await deps.requisitions.decide(...ctx(req), idParam(req), parse(requisitionDecisionBody, req.body)));
  });
  r.post('/recruit/requisitions/:id/status', gate(S.requisitions, AccessLevel.WRITE), async (req, res) => {
    const body = parse(requisitionStatusBody, req.body);
    res.json(await deps.requisitions.setStatus(...ctx(req), idParam(req), body.action, body.reason ?? null));
  });
  r.post('/recruit/requisitions/:id/jobs', gate(S.requisitions, AccessLevel.WRITE), async (req, res) => {
    const body = parse(requisitionJobBody, req.body);
    res.json(await deps.requisitions.linkJob(...ctx(req), idParam(req), body.jobId, body.link));
  });

  // --- Referrals: employee self-service ------------------------------------------------------
  const mine = gate(S.myReferrals, AccessLevel.READ);
  r.get('/recruit/me/referrals', mine, async (req, res) => {
    res.json(await deps.referrals.mine(...ctx(req)));
  });
  r.get('/recruit/me/referrals/jobs', mine, async (req, res) => {
    res.json(await deps.referrals.openJobs(...ctx(req)));
  });
  r.post('/recruit/me/referrals', gate(S.myReferrals, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await deps.referrals.refer(...ctx(req), parse(referralBody, req.body)));
  });
  r.post('/recruit/me/referrals/links', gate(S.myReferrals, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await deps.referrals.createLink(...ctx(req), parse(referralLinkBody, req.body ?? {}).jobId ?? null));
  });

  // --- Referrals: program administration -----------------------------------------------------
  r.get('/recruit/referrals', gate(S.referrals, AccessLevel.READ), async (req, res) => {
    res.json(await deps.referrals.list(...ctx(req), parse(referralListQuery, req.query)));
  });
  r.get('/recruit/referrals/stats', gate(S.referrals, AccessLevel.READ), async (req, res) => {
    res.json(await deps.referrals.stats(...ctx(req), parse(daysQuery, req.query).days));
  });
  r.post('/recruit/referrals/:id/bonus', gate(S.referrals, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.referrals.setBonus(...ctx(req), idParam(req), parse(bonusBody, req.body)));
  });

  // --- Talent pools & nurture ----------------------------------------------------------------
  const talent = gate(S.talent, AccessLevel.READ);
  const talentWrite = gate(S.talent, AccessLevel.WRITE);
  r.get('/recruit/talent/pools', talent, async (req, res) => {
    res.json(await deps.talent.pools(...ctx(req)));
  });
  r.post('/recruit/talent/pools', talentWrite, async (req, res) => {
    res.status(201).json(await deps.talent.createPool(...ctx(req), parse(poolBody, req.body)));
  });
  r.post('/recruit/talent/preview', talent, async (req, res) => {
    res.json(await deps.talent.previewCriteria(...ctx(req), parse(smartCriteria, req.body)));
  });
  r.patch('/recruit/talent/pools/:id', talentWrite, async (req, res) => {
    res.json(await deps.talent.updatePool(...ctx(req), idParam(req), parsePatch(poolBody.partial(), req.body)));
  });
  r.delete('/recruit/talent/pools/:id', talentWrite, async (req, res) => {
    res.json(await deps.talent.deletePool(...ctx(req), idParam(req)));
  });
  r.get('/recruit/talent/pools/:id/members', talent, async (req, res) => {
    res.json(await deps.talent.members(...ctx(req), idParam(req), parse(poolMembersQuery, req.query)));
  });
  r.post('/recruit/talent/pools/:id/members', talentWrite, async (req, res) => {
    res.json(await deps.talent.addMembers(...ctx(req), idParam(req), parse(poolMembersBody, req.body)));
  });
  r.delete('/recruit/talent/pools/:id/members/:candidateId', talentWrite, async (req, res) => {
    res.json(await deps.talent.removeMember(...ctx(req), idParam(req), idParam(req, 'candidateId')));
  });
  r.get('/recruit/candidates/:id/pools', talent, async (req, res) => {
    res.json(await deps.talent.poolsOf(...ctx(req), idParam(req)));
  });
  r.get('/recruit/talent/sequences', talent, async (req, res) => {
    res.json(await deps.talent.sequences(...ctx(req), parse(sequencesQuery, req.query).poolId ?? null));
  });
  r.post('/recruit/talent/sequences', talentWrite, async (req, res) => {
    res.status(201).json(await deps.talent.createSequence(...ctx(req), parse(sequenceBody, req.body)));
  });
  r.patch('/recruit/talent/sequences/:id', talentWrite, async (req, res) => {
    res.json(await deps.talent.updateSequence(...ctx(req), idParam(req), parsePatch(sequencePatchBody, req.body)));
  });
  r.post('/recruit/talent/sequences/:id/enroll', talentWrite, async (req, res) => {
    res.json(await deps.talent.enroll(...ctx(req), idParam(req), parse(enrollBody, req.body ?? {}).candidateIds));
  });
  r.get('/recruit/talent/sequences/:id/enrollments', talent, async (req, res) => {
    res.json(await deps.talent.enrollments(...ctx(req), idParam(req)));
  });

  // --- SLAs ----------------------------------------------------------------------------------
  const analytics = gate(S.analytics, AccessLevel.READ);
  r.get('/recruit/sla/policies', analytics, async (req, res) => {
    res.json(await deps.sla.policies(...ctx(req)));
  });
  r.post('/recruit/sla/policies', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await deps.sla.savePolicy(...ctx(req), null, parse(slaPolicyBody, req.body)));
  });
  r.post('/recruit/sla/policies/recommended', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.sla.addRecommended(...ctx(req)));
  });
  r.put('/recruit/sla/policies/:id', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.sla.savePolicy(...ctx(req), idParam(req), parse(slaPolicyBody, req.body)));
  });
  r.delete('/recruit/sla/policies/:id', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.sla.deletePolicy(...ctx(req), idParam(req)));
  });
  r.get('/recruit/sla/breaches', analytics, async (req, res) => {
    res.json(await deps.sla.breaches(...ctx(req), parse(slaBreachQuery, req.query)));
  });
  r.get('/recruit/sla/report', analytics, async (req, res) => {
    res.json(await deps.sla.report(...ctx(req), parse(daysQuery, req.query).days));
  });

  // --- Candidate experience surveys ----------------------------------------------------------
  r.get('/recruit/surveys', analytics, async (req, res) => {
    res.json(await deps.surveys.list(...ctx(req)));
  });
  r.post('/recruit/surveys', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await deps.surveys.save(...ctx(req), null, parse(surveyBody, req.body)));
  });
  r.put('/recruit/surveys/:id', gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.surveys.save(...ctx(req), idParam(req), parse(surveyBody, req.body)));
  });
  r.get('/recruit/surveys/report', analytics, async (req, res) => {
    const q = parse(daysQuery, req.query);
    res.json(await deps.surveys.report(...ctx(req), { days: q.days, surveyId: q.surveyId }));
  });

  // --- Diversity (aggregate, k-anonymous) ----------------------------------------------------
  r.get('/recruit/diversity/report', gate(S.diversity, AccessLevel.READ), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const q = parse(daysQuery, req.query);
    res.json(await deps.diversity.report(...ctx(req), { days: q.days, jobId: q.jobId }));
  });

  // --- Background & reference checks ---------------------------------------------------------
  const cand = gate(S.candidates, AccessLevel.READ);
  r.get('/recruit/applications/:id/checks', cand, async (req, res) => {
    res.json(await deps.checks.forApplication(...ctx(req), idParam(req)));
  });
  r.post('/recruit/applications/:id/checks/background', gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await deps.checks.requestBackground(...ctx(req), idParam(req), parse(backgroundRequestBody, req.body)));
  });
  r.patch('/recruit/checks/background/:id', gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.checks.update(...ctx(req), idParam(req), parse(backgroundUpdateBody, req.body)));
  });
  r.post('/recruit/checks/background/:id/adjudicate', gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.checks.adjudicate(...ctx(req), idParam(req), parse(adjudicateBody, req.body)));
  });
  r.post('/recruit/applications/:id/checks/references', gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await deps.checks.requestReference(...ctx(req), idParam(req), parse(referenceRequestBody, req.body)));
  });
  r.post('/recruit/checks/references/:id/cancel', gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await deps.checks.cancelReference(...ctx(req), idParam(req)));
  });

  // --- Blind review --------------------------------------------------------------------------
  r.post('/recruit/applications/:id/reveal', gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await deps.blind.reveal(actorOf(req), workspaceParam(req), idParam(req), parse(revealBody, req.body).reason));
  });

  // --- Tracking & attribution reports --------------------------------------------------------
  r.get('/recruit/analytics/sources', analytics, async (req, res) => {
    res.json(await deps.tracking.sources(...ctx(req), parse(daysQuery, req.query).days));
  });
  r.get('/recruit/analytics/careers-funnel', analytics, async (req, res) => {
    const q = parse(daysQuery, req.query);
    res.json(await deps.tracking.careersFunnel(...ctx(req), q.days, q.jobId));
  });
  r.get('/recruit/analytics/email-engagement', analytics, async (req, res) => {
    res.json(await deps.tracking.emailEngagement(...ctx(req), parse(daysQuery, req.query).days));
  });
  r.get('/recruit/analytics/recruiter-activity', analytics, async (req, res) => {
    res.json(await deps.tracking.recruiterActivity(...ctx(req), parse(daysQuery, req.query).days));
  });
  r.get('/recruit/analytics/source-costs', analytics, async (req, res) => {
    res.json(await deps.tracking.costs(...ctx(req)));
  });
  r.post('/recruit/analytics/source-costs', gate(S.analytics, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.tracking.saveCost(...ctx(req), parse(sourceCostBody, req.body)));
  });
  r.delete('/recruit/analytics/source-costs/:id', gate(S.analytics, AccessLevel.UPDATE), async (req, res) => {
    res.json(await deps.tracking.deleteCost(...ctx(req), idParam(req)));
  });

  return r;
}

/**
 * Unauthenticated token links, mounted at `/api/v1/careers`: email open/click tracking,
 * marketing unsubscribe, survey answers, background-check consent, referee forms and the
 * careers-site analytics beacon. Every token is either signed or a stored hash.
 */
export function createProgramsPublicRouter(deps: {
  talent: TalentService;
  surveys: SurveysService;
  checks: ChecksService;
  tracking: TrackingService;
  trackLimit?: RequestHandler;
  formLimit?: RequestHandler;
}): Router {
  const r = Router();
  const pass: RequestHandler = (_req, _res, next) => next();
  const trackLimit = deps.trackLimit ?? pass;
  const formLimit = deps.formLimit ?? pass;
  const token = (req: Request) => String(req.params.token ?? '');

  // Tracking never fails visibly: a broken pixel or redirect would only hurt the reader.
  r.get('/t/o/:token', async (req, res) => {
    await deps.tracking.opened(token(req).replace(/\.gif$/, '')).catch(() => undefined);
    res.setHeader('Cache-Control', 'no-store, private');
    res.type('image/gif').send(TRANSPARENT_GIF);
  });
  r.get('/t/c/:id', async (req, res) => {
    const url = typeof req.query.u === 'string' ? req.query.u : '';
    const mac = typeof req.query.s === 'string' ? req.query.s : '';
    const target = await deps.tracking.clicked(String(req.params.id ?? ''), url, mac).catch(() => null);
    if (!target) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'This link is no longer valid' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(302, target);
  });
  r.post('/track', trackLimit, async (req, res) => {
    await deps.tracking.track(parse(careersTrackBody, req.body)).catch(() => undefined);
    res.status(204).end();
  });

  // POST only: the emailed link opens a careers page that confirms first (mail scanners prefetch GETs).
  r.post('/unsubscribe/:token', formLimit, async (req, res) => {
    res.json(await deps.talent.unsubscribe(token(req)));
  });

  r.get('/surveys/:token', formLimit, async (req, res) => {
    res.json(await deps.surveys.open(token(req)));
  });
  r.post('/surveys/:token', formLimit, async (req, res) => {
    res.json(await deps.surveys.answer(token(req), parse(surveyAnswerBody, req.body)));
  });

  r.get('/checks/background/:token', formLimit, async (req, res) => {
    res.json(await deps.checks.consentView(token(req)));
  });
  r.post('/checks/background/:token', formLimit, async (req, res) => {
    res.json(await deps.checks.consent(token(req), parse(consentBody, req.body)));
  });

  r.get('/reference/:token', formLimit, async (req, res) => {
    res.json(await deps.checks.referenceView(token(req)));
  });
  r.post('/reference/:token', formLimit, async (req, res) => {
    res.json(await deps.checks.referenceAnswer(token(req), parse(referenceAnswerBody, req.body)));
  });

  return r;
}

/** Mounted under the signed-in `/careers/me` router: voluntary self-identification per application. */
export function createPortalSelfIdRouter(deps: { diversity: DiversityService }): Router {
  const r = Router();
  const accountOf = (req: Request) => (req.candidate as { accountId: string }).accountId;
  r.get('/applications/:id/self-id', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await deps.diversity.candidateForm(accountOf(req), idParam(req)));
  });
  r.put('/applications/:id/self-id', async (req, res) => {
    res.json(await deps.diversity.candidateSave(accountOf(req), idParam(req), parse(selfIdBody, req.body)));
  });
  r.delete('/applications/:id/self-id', async (req, res) => {
    res.json(await deps.diversity.candidateWithdraw(accountOf(req), idParam(req)));
  });
  return r;
}
