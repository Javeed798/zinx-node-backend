import { type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { AutomationsService } from '../ops/automations.service.js';
import type { RecruiterDeskService } from '../ops/desk.service.js';
import type { LiveInterviewsService } from '../ops/live.service.js';
import {
  applyKitBody,
  debriefDecisionBody,
  debriefOpenBody,
  debriefVoteBody,
  guestFeedbackBody,
  guestLinkBody,
  jobFromTemplateBody,
  kitBody,
  kitPatchBody,
  kitProgressBody,
  ruleBody,
  rulePatchBody,
  runsQuery,
  saveAsTemplateBody,
  taskBody,
  taskListQuery,
  taskPatchBody,
  templateBody,
  templatePatchBody,
} from '../ops/ops.schemas.js';
import type { InterviewPanelService } from '../ops/panel.service.js';
import { parsePatch } from './patch.js';

export type OpsServices = {
  live: LiveInterviewsService;
  panel: InterviewPanelService;
  automations: AutomationsService;
  desk: RecruiterDeskService;
};

const reissueBody = z.object({ notify: z.boolean().default(true) });
const kitListQuery = z.object({ all: z.enum(['true', 'false']).optional() });

/** Staff routes for live interviews, panel tooling, automations and the recruiter desk. */
export function createOpsRouter(deps: { permit: RequirePermissionFactory } & OpsServices): Router {
  const r = Router({ mergeParams: true });
  const gate = (slug: string, level: number): RequestHandler => deps.permit.require(slug, level).handler;
  const iv = { read: gate(RECRUIT_SLUGS.interviews, AccessLevel.READ), write: gate(RECRUIT_SLUGS.interviews, AccessLevel.WRITE) };
  const cand = { read: gate(RECRUIT_SLUGS.candidates, AccessLevel.READ), write: gate(RECRUIT_SLUGS.candidates, AccessLevel.WRITE) };
  const jobs = { read: gate(RECRUIT_SLUGS.jobs, AccessLevel.READ), write: gate(RECRUIT_SLUGS.jobs, AccessLevel.UPDATE) };
  const base = '/recruit';
  const { live, panel, automations, desk } = deps;

  // --- Live board & sharing ----------------------------------------------------------------------
  r.get(`${base}/live`, iv.read, async (req, res) => {
    res.json(await live.board(actorOf(req), workspaceParam(req)));
  });
  r.get(`${base}/interviews/:id/share`, iv.read, async (req, res) => {
    res.json(await live.share(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/interviews/:id/guests`, iv.read, async (req, res) => {
    res.status(201).json(await live.createGuest(actorOf(req), workspaceParam(req), idParam(req), parse(guestLinkBody, req.body)));
  });
  r.post(`${base}/interview-guests/:id/reissue`, iv.read, async (req, res) => {
    res.json(await live.reissueGuest(actorOf(req), workspaceParam(req), idParam(req), parse(reissueBody, req.body ?? {}).notify));
  });
  r.delete(`${base}/interview-guests/:id`, iv.read, async (req, res) => {
    res.json(await live.revokeGuest(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Interview kits ----------------------------------------------------------------------------
  r.get(`${base}/interview-kits`, iv.read, async (req, res) => {
    const q = parse(kitListQuery, req.query);
    res.json({ items: await panel.listKits(actorOf(req), workspaceParam(req), q.all === 'true') });
  });
  r.get(`${base}/interview-kits/:id`, iv.read, async (req, res) => {
    res.json(await panel.getKit(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/interview-kits`, iv.write, async (req, res) => {
    res.status(201).json(await panel.createKit(actorOf(req), workspaceParam(req), parse(kitBody, req.body)));
  });
  r.patch(`${base}/interview-kits/:id`, iv.write, async (req, res) => {
    res.json(await panel.updateKit(actorOf(req), workspaceParam(req), idParam(req), parsePatch(kitPatchBody, req.body)));
  });
  r.delete(`${base}/interview-kits/:id`, iv.write, async (req, res) => {
    res.json(await panel.deleteKit(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/interviews/:id/kit`, iv.read, async (req, res) => {
    res.json(await panel.applyKit(actorOf(req), workspaceParam(req), idParam(req), parse(applyKitBody, req.body)));
  });
  r.put(`${base}/interviews/:id/kit-progress`, iv.read, async (req, res) => {
    res.json(await panel.saveKitProgress(actorOf(req), workspaceParam(req), idParam(req), parse(kitProgressBody, req.body)));
  });

  // --- Debriefs ----------------------------------------------------------------------------------
  r.get(`${base}/applications/:id/debrief`, cand.read, async (req, res) => {
    res.json(await panel.debrief(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/applications/:id/debrief`, cand.read, async (req, res) => {
    res.json(await panel.openDebrief(actorOf(req), workspaceParam(req), idParam(req), parse(debriefOpenBody, req.body ?? {})));
  });
  r.put(`${base}/applications/:id/debrief/vote`, cand.read, async (req, res) => {
    res.json(await panel.vote(actorOf(req), workspaceParam(req), idParam(req), parse(debriefVoteBody, req.body)));
  });
  r.post(`${base}/applications/:id/debrief/decision`, cand.read, async (req, res) => {
    res.json(await panel.decide(actorOf(req), workspaceParam(req), idParam(req), parse(debriefDecisionBody, req.body)));
  });

  // --- Automations -------------------------------------------------------------------------------
  r.get(`${base}/automations`, cand.read, async (req, res) => {
    res.json({ items: await automations.list(actorOf(req), workspaceParam(req)) });
  });
  r.get(`${base}/automations/runs`, cand.read, async (req, res) => {
    res.json(await automations.runs(actorOf(req), workspaceParam(req), parse(runsQuery, req.query)));
  });
  r.post(`${base}/automations/runs/:id/retry`, cand.write, async (req, res) => {
    res.json(await automations.retry(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/automations`, cand.write, async (req, res) => {
    res.status(201).json(await automations.create(actorOf(req), workspaceParam(req), parse(ruleBody, req.body)));
  });
  r.get(`${base}/automations/:id`, cand.read, async (req, res) => {
    res.json(await automations.get(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/automations/:id`, cand.write, async (req, res) => {
    res.json(await automations.update(actorOf(req), workspaceParam(req), idParam(req), parse(rulePatchBody, req.body)));
  });
  r.delete(`${base}/automations/:id`, cand.write, async (req, res) => {
    res.json(await automations.remove(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Recruiter tasks ---------------------------------------------------------------------------
  r.get(`${base}/tasks`, cand.read, async (req, res) => {
    res.json(await desk.listTasks(actorOf(req), workspaceParam(req), parse(taskListQuery, req.query)));
  });
  r.post(`${base}/tasks`, cand.write, async (req, res) => {
    res.status(201).json(await desk.createTask(actorOf(req), workspaceParam(req), parse(taskBody, req.body)));
  });
  r.patch(`${base}/tasks/:id`, cand.read, async (req, res) => {
    res.json(await desk.updateTask(actorOf(req), workspaceParam(req), idParam(req), parsePatch(taskPatchBody, req.body)));
  });
  r.delete(`${base}/tasks/:id`, cand.read, async (req, res) => {
    res.json(await desk.deleteTask(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Job templates -----------------------------------------------------------------------------
  r.get(`${base}/job-templates`, jobs.read, async (req, res) => {
    res.json({ items: await desk.listTemplates(actorOf(req), workspaceParam(req)) });
  });
  r.post(`${base}/job-templates`, jobs.write, async (req, res) => {
    res.status(201).json(await desk.createTemplate(actorOf(req), workspaceParam(req), parse(templateBody, req.body)));
  });
  r.patch(`${base}/job-templates/:id`, jobs.write, async (req, res) => {
    res.json(await desk.updateTemplate(actorOf(req), workspaceParam(req), idParam(req), parsePatch(templatePatchBody, req.body)));
  });
  r.delete(`${base}/job-templates/:id`, jobs.write, async (req, res) => {
    res.json(await desk.deleteTemplate(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/job-templates/:id/jobs`, jobs.write, async (req, res) => {
    res.status(201).json(await desk.createJobFromTemplate(actorOf(req), workspaceParam(req), idParam(req), parse(jobFromTemplateBody, req.body)));
  });
  r.post(`${base}/jobs/:id/save-as-template`, jobs.write, async (req, res) => {
    res.status(201).json(await desk.saveJobAsTemplate(actorOf(req), workspaceParam(req), idParam(req), parse(saveAsTemplateBody, req.body)));
  });

  return r;
}

const tokenParam = z.string().min(10).max(200);

/** Public: the guest scorecard (by guest-link token) and job feeds for aggregators. */
export function createOpsPublicRouter(deps: { live: LiveInterviewsService; desk: RecruiterDeskService; formLimit?: RequestHandler }): Router {
  const r = Router();
  const limited = deps.formLimit ? [deps.formLimit] : [];
  r.get('/interview-guest/:token', ...limited, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await deps.live.guestForm(parse(tokenParam, req.params.token)));
  });
  r.post('/interview-guest/:token/feedback', ...limited, async (req, res) => {
    res.json(await deps.live.submitGuestFeedback(parse(tokenParam, req.params.token), parse(guestFeedbackBody, req.body)));
  });
  r.get('/feeds/:slug.xml', async (req, res) => {
    const body = await deps.desk.feedXml(parse(z.string().min(1).max(120), req.params.slug));
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=900');
    res.send(body);
  });
  r.get('/feeds/:slug.json', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=900');
    res.json(await deps.desk.feedJson(parse(z.string().min(1).max(120), req.params.slug)));
  });
  return r;
}
