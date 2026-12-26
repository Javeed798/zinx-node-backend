import { type Request, type RequestHandler, type Response, Router } from 'express';
import { passThrough } from '../../platform/http/idempotency.js';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { parsePatch } from './patch.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { ApplicationsService } from '../applications.service.js';
import type { CandidatesService } from '../candidates.service.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { JobsService } from '../jobs.service.js';
import {
  applicationListQuery,
  applicationPatchBody,
  bulkBody,
  candidatePatchBody,
  companyBody,
  compareQuery,
  createApplicationBody,
  jobBodySchema,
  jobListQuery,
  jobPatchSchema,
  moveBody,
  noteBody,
  publishBody,
  reasonBody,
  rejectBody,
  stageBody,
  stageReorderBody,
  templateBody,
} from '../schemas.js';
import type { RecruitSettingsService } from '../settings.service.js';

const teamBody = z.object({
  team: z.array(z.object({ userId: z.string().uuid(), role: z.enum(['recruiter', 'hiring_manager', 'interviewer', 'coordinator', 'evaluator']) })).max(50),
});
const pipelineQuery = z.object({
  q: z.string().trim().max(200).optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  includeClosed: z.enum(['true', 'false']).optional(),
});
const candidateListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().max(40).optional(),
  source: z.string().max(40).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});
const importBody = z.object({
  jobId: z.string().uuid().optional(),
  email: z.string().trim().email().optional(),
  firstName: z.string().trim().max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  source: z.string().trim().max(40).optional(),
});
const mergeBody = z.object({ duplicateId: z.string().uuid() });
const previewBody = z.object({ subject: z.string().max(300), body: z.string().max(20000) });

export type CoreRouteDeps = {
  permit: RequirePermissionFactory;
  files: PeopleFileStore;
  jobs: JobsService;
  applications: ApplicationsService;
  candidates: CandidatesService;
  settings: RecruitSettingsService;
  idempotent?: RequestHandler;
};

export function createRecruitCoreRouter(deps: CoreRouteDeps): Router {
  const r = Router({ mergeParams: true });
  const gate = (slug: string, level: number) => deps.permit.require(slug, level).handler;
  const S = RECRUIT_SLUGS;
  const { jobs, applications, candidates, settings } = deps;
  const once = deps.idempotent ?? passThrough;
  const base = '/recruit';

  // --- Jobs -----------------------------------------------------------------
  r.get(`${base}/jobs`, gate(S.jobs, AccessLevel.READ), async (req: Request, res: Response) => {
    res.json(await jobs.list(actorOf(req), workspaceParam(req), parse(jobListQuery, req.query)));
  });
  r.post(`${base}/jobs`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await jobs.create(actorOf(req), workspaceParam(req), parse(jobBodySchema, req.body)));
  });
  r.get(`${base}/jobs/:id`, gate(S.jobs, AccessLevel.READ), async (req, res) => {
    res.json(await jobs.get(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/jobs/:id`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.json(await jobs.update(actorOf(req), workspaceParam(req), idParam(req), parsePatch(jobPatchSchema, req.body)));
  });
  r.delete(`${base}/jobs/:id`, gate(S.jobs, AccessLevel.DELETE), async (req, res) => {
    res.json(await jobs.remove(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/jobs/:id/publish`, gate(S.jobs, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.publish(actorOf(req), workspaceParam(req), idParam(req), parse(publishBody, req.body ?? {}).publishAt));
  });
  r.post(`${base}/jobs/:id/unpublish`, gate(S.jobs, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.unpublish(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/jobs/:id/close`, gate(S.jobs, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.close(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/jobs/:id/archive`, gate(S.jobs, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.archive(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/jobs/:id/restore`, gate(S.jobs, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.restore(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/jobs/:id/duplicate`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await jobs.duplicate(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.put(`${base}/jobs/:id/team`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.json(await jobs.setTeam(actorOf(req), workspaceParam(req), idParam(req), parse(teamBody, req.body).team));
  });
  r.get(`${base}/jobs/:id/pipeline`, gate(S.pipeline, AccessLevel.READ), async (req, res) => {
    const q = parse(pipelineQuery, req.query);
    res.json(await jobs.pipeline(actorOf(req), workspaceParam(req), idParam(req), { q: q.q, minScore: q.minScore, includeClosed: q.includeClosed === 'true' }));
  });

  // --- Pipeline stages (per job, or the workspace template when jobId = "template") --
  r.get(`${base}/stages/template`, gate(S.settings, AccessLevel.READ), async (req, res) => {
    res.json(await jobs.workspaceStages(actorOf(req), workspaceParam(req)));
  });
  r.post(`${base}/stages/template`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await jobs.addStage(actorOf(req), workspaceParam(req), null, parse(stageBody, req.body)));
  });
  r.put(`${base}/stages/template/order`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await jobs.reorderStages(actorOf(req), workspaceParam(req), null, parse(stageReorderBody, req.body).stageIds));
  });
  r.post(`${base}/jobs/:id/stages`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await jobs.addStage(actorOf(req), workspaceParam(req), idParam(req), parse(stageBody, req.body)));
  });
  r.put(`${base}/jobs/:id/stages/order`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.json(await jobs.reorderStages(actorOf(req), workspaceParam(req), idParam(req), parse(stageReorderBody, req.body).stageIds));
  });
  r.patch(`${base}/stages/:id`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.json(await jobs.updateStage(actorOf(req), workspaceParam(req), idParam(req), parsePatch(stageBody.partial(), req.body)));
  });
  r.delete(`${base}/stages/:id`, gate(S.jobs, AccessLevel.WRITE), async (req, res) => {
    res.json(await jobs.deleteStage(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Applications ----------------------------------------------------------
  r.get(`${base}/applications`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await applications.list(actorOf(req), workspaceParam(req), parse(applicationListQuery, req.query)));
  });
  r.get(`${base}/applications/export`, gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    const csv = await applications.export(actorOf(req), workspaceParam(req), parse(applicationListQuery, req.query));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="applications-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  });
  r.post(`${base}/applications`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.status(201).json(await applications.create(actorOf(req), workspaceParam(req), parse(createApplicationBody, req.body)));
  });
  r.post(`${base}/applications/bulk`, gate(S.candidates, AccessLevel.WRITE), once, async (req, res) => {
    res.json(await applications.bulk(actorOf(req), workspaceParam(req), parse(bulkBody, req.body)));
  });
  r.get(`${base}/applications/compare`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    const { ids } = parse(compareQuery, req.query);
    res.json(await candidates.compare(actorOf(req), workspaceParam(req), ids.split(',').map((s) => s.trim()).filter(Boolean)));
  });
  r.get(`${base}/applications/:id`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await applications.detail(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/applications/:id`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await applications.patch(actorOf(req), workspaceParam(req), idParam(req), parse(applicationPatchBody, req.body)));
  });
  r.post(`${base}/applications/:id/move`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await applications.move(actorOf(req), workspaceParam(req), idParam(req), parse(moveBody, req.body)));
  });
  r.post(`${base}/applications/:id/reject`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await applications.reject(actorOf(req), workspaceParam(req), idParam(req), parse(rejectBody, req.body)));
  });
  r.post(`${base}/applications/:id/rematch`, gate(S.candidates, AccessLevel.WRITE), async (req, res) => {
    res.json(await applications.rematch(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.get(`${base}/applications/:id/events`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await applications.events(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Candidates ------------------------------------------------------------
  r.get(`${base}/candidates`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await candidates.list(actorOf(req), workspaceParam(req), parse(candidateListQuery, req.query)));
  });
  r.post(`${base}/candidates/parse-resume`, gate(S.candidates, AccessLevel.WRITE), deps.files.single, async (req, res) => {
    res.json(await candidates.previewParse(req.file));
  });
  r.post(`${base}/candidates/import`, gate(S.candidates, AccessLevel.UPDATE), deps.files.single, async (req, res) => {
    res.status(201).json(await candidates.importResume(actorOf(req), workspaceParam(req), req.file, parse(importBody, req.body ?? {})));
  });
  r.get(`${base}/candidates/:id`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await candidates.detail(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.patch(`${base}/candidates/:id`, gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.json(await candidates.update(actorOf(req), workspaceParam(req), idParam(req), parsePatch(candidatePatchBody, req.body)));
  });
  r.delete(`${base}/candidates/:id`, gate(S.candidates, AccessLevel.DELETE), async (req, res) => {
    res.json(await candidates.remove(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/candidates/:id/resumes`, gate(S.candidates, AccessLevel.WRITE), deps.files.single, async (req, res) => {
    const apply = String((req.body as { apply?: string } | undefined)?.apply ?? 'true') !== 'false';
    res.status(201).json(await candidates.uploadResume(actorOf(req), workspaceParam(req), idParam(req), req.file, apply));
  });
  r.get(`${base}/resumes/:id/file`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    const file = await candidates.openResume(actorOf(req), workspaceParam(req), idParam(req));
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(file.fileName)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    file.stream.pipe(res);
  });
  r.get(`${base}/candidates/:id/duplicates`, gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.json(await candidates.duplicates(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/candidates/:id/merge`, gate(S.candidates, AccessLevel.UPDATE), async (req, res) => {
    res.json(await candidates.merge(actorOf(req), workspaceParam(req), idParam(req), parse(mergeBody, req.body).duplicateId));
  });
  r.get(`${base}/candidates/:id/notes`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await applications.notes(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/candidates/:id/notes`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.status(201).json(await applications.addNote(actorOf(req), workspaceParam(req), idParam(req), parse(noteBody, req.body)));
  });
  r.delete(`${base}/notes/:id`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await applications.deleteNote(actorOf(req), workspaceParam(req), idParam(req)));
  });

  // --- Settings ----------------------------------------------------------------
  r.get(`${base}/settings/reasons`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await settings.reasons(actorOf(req), workspaceParam(req)));
  });
  r.post(`${base}/settings/reasons`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await settings.createReason(actorOf(req), workspaceParam(req), parse(reasonBody, req.body)));
  });
  r.patch(`${base}/settings/reasons/:id`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await settings.updateReason(actorOf(req), workspaceParam(req), idParam(req), parsePatch(reasonBody.partial(), req.body)));
  });
  r.delete(`${base}/settings/reasons/:id`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await settings.deleteReason(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.get(`${base}/settings/templates`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(await settings.templates(actorOf(req), workspaceParam(req)));
  });
  r.post(`${base}/settings/templates/preview`, gate(S.candidates, AccessLevel.READ), async (req, res) => {
    res.json(settings.previewTemplate(parse(previewBody, req.body)));
  });
  r.post(`${base}/settings/templates`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.status(201).json(await settings.createTemplate(actorOf(req), workspaceParam(req), parse(templateBody, req.body)));
  });
  r.patch(`${base}/settings/templates/:id`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await settings.updateTemplate(actorOf(req), workspaceParam(req), idParam(req), parsePatch(templateBody.partial(), req.body)));
  });
  r.delete(`${base}/settings/templates/:id`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await settings.deleteTemplate(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.get(`${base}/settings/company`, gate(S.dashboard, AccessLevel.READ), async (req, res) => {
    res.json(await settings.company(actorOf(req), workspaceParam(req)));
  });
  r.patch(`${base}/settings/company`, gate(S.settings, AccessLevel.UPDATE), async (req, res) => {
    res.json(await settings.updateCompany(actorOf(req), workspaceParam(req), parse(companyBody, req.body)));
  });
  r.get(`${base}/members`, gate(S.dashboard, AccessLevel.READ), async (req, res) => {
    res.json(await settings.members(actorOf(req), workspaceParam(req), typeof req.query.q === 'string' ? req.query.q : undefined));
  });

  return r;
}
