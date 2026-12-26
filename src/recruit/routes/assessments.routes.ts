import { type Request, type RequestHandler, Router } from 'express';
import { passThrough } from '../../platform/http/idempotency.js';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { AssessmentAnalyticsService } from '../assessments/assessment-analytics.service.js';
import type { AssessmentAttemptsService, InviteRef } from '../assessments/attempts.service.js';
import type { CodeExecutionService } from '../assessments/code-execution.service.js';
import type { LiveProctoringService } from '../assessments/live-proctoring.service.js';
import type { ProctoringService } from '../assessments/proctoring.service.js';
import type { QuestionBankService } from '../assessments/question-bank.service.js';
import type { CandidateAuthService } from '../careers/candidate-auth.service.js';
import { RECRUIT_SLUGS } from '../common.js';
import {
  assessmentAnalyticsExportQuery,
  assessmentAnalyticsQuery,
  assessmentBody,
  gradeBody,
  integrityEventType,
  inviteBody,
  heartbeatBody,
  proctorActionBody,
  proctoringConsentBody,
  proctoringSnapshotMeta,
  questionBody,
  questionListQuery,
  runCodeBody,
} from '../schemas.js';

const inviteListQuery = z.object({
  assessmentId: z.string().uuid().optional(),
  applicationId: z.string().uuid().optional(),
  status: z.enum(['invited', 'started', 'submitted', 'graded', 'expired', 'cancelled']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
const assessmentListQuery = z.object({ q: z.string().trim().max(200).optional(), status: z.enum(['draft', 'active', 'archived']).optional() });
const extendBody = z.object({ days: z.number().int().min(0).max(60).optional(), minutes: z.number().int().min(0).max(600).optional() });
const answerBody = z.object({
  choice: z.array(z.string().max(40)).max(20).optional(),
  text: z.string().max(50_000).optional(),
  code: z
    .object({
      language: z.string().min(1).max(30),
      files: z.array(z.object({ path: z.string().min(1).max(200), content: z.string().max(200_000) })).min(1).max(20),
    })
    .optional(),
});
const integrityBody = z.object({
  type: integrityEventType,
  questionId: z.string().uuid().nullable().optional(),
  /** Small numeric facts about the event, e.g. `{ faces: 2 }` or `{ chars: 640, ms: 900 }`. */
  detail: z.record(z.string().max(20), z.number().finite()).refine((d) => Object.keys(d).length <= 6, 'Too many detail fields').optional(),
});
const candidateRunBody = runCodeBody.extend({ questionId: z.string().uuid() });
const liveQuery = z.object({ assessmentId: z.string().uuid().optional() });

export function createAssessmentsRouter(deps: {
  permit: RequirePermissionFactory;
  bank: QuestionBankService;
  attempts: AssessmentAttemptsService;
  code: CodeExecutionService;
  analytics?: AssessmentAnalyticsService;
  proctoring?: ProctoringService;
  live?: LiveProctoringService;
}): Router {
  const r = Router({ mergeParams: true });
  const S = RECRUIT_SLUGS.assessments;
  const read = deps.permit.require(S, AccessLevel.READ).handler;
  const write = deps.permit.require(S, AccessLevel.WRITE).handler;
  const update = deps.permit.require(S, AccessLevel.UPDATE).handler;
  const remove = deps.permit.require(S, AccessLevel.DELETE).handler;
  const interviewsRead = deps.permit.require(RECRUIT_SLUGS.interviews, AccessLevel.READ).handler;
  const { bank, attempts } = deps;
  const base = '/recruit';

  r.get(`${base}/code/languages`, interviewsRead, async (_req, res) => {
    res.json(await deps.code.languages());
  });
  r.post(`${base}/code/run`, read, async (req, res) => {
    res.json(await bank.runScratch(actorOf(req), workspaceParam(req), parse(runCodeBody, req.body)));
  });

  r.get(`${base}/questions`, read, async (req, res) => {
    res.json(await bank.listQuestions(actorOf(req), workspaceParam(req), parse(questionListQuery, req.query)));
  });
  r.post(`${base}/questions`, write, async (req, res) => {
    res.status(201).json(await bank.createQuestion(actorOf(req), workspaceParam(req), parse(questionBody, req.body)));
  });
  r.get(`${base}/questions/:id`, read, async (req, res) => {
    res.json(await bank.getQuestion(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.put(`${base}/questions/:id`, update, async (req, res) => {
    res.json(await bank.updateQuestion(actorOf(req), workspaceParam(req), idParam(req), parse(questionBody, req.body)));
  });
  r.post(`${base}/questions/:id/duplicate`, write, async (req, res) => {
    res.status(201).json(await bank.duplicateQuestion(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/questions/:id/try`, write, async (req, res) => {
    res.json(await bank.tryQuestion(actorOf(req), workspaceParam(req), idParam(req), parse(runCodeBody, req.body)));
  });
  r.delete(`${base}/questions/:id`, remove, async (req, res) => {
    res.json(await bank.removeQuestion(actorOf(req), workspaceParam(req), idParam(req)));
  });

  r.get(`${base}/assessments`, read, async (req, res) => {
    res.json(await bank.listAssessments(actorOf(req), workspaceParam(req), parse(assessmentListQuery, req.query)));
  });
  r.post(`${base}/assessments`, write, async (req, res) => {
    res.status(201).json(await bank.createAssessment(actorOf(req), workspaceParam(req), parse(assessmentBody, req.body)));
  });
  r.get(`${base}/assessments/:id`, read, async (req, res) => {
    res.json(await bank.getAssessment(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.put(`${base}/assessments/:id`, update, async (req, res) => {
    res.json(await bank.updateAssessment(actorOf(req), workspaceParam(req), idParam(req), parse(assessmentBody, req.body)));
  });
  r.post(`${base}/assessments/:id/duplicate`, write, async (req, res) => {
    res.status(201).json(await bank.duplicateAssessment(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.delete(`${base}/assessments/:id`, remove, async (req, res) => {
    res.json(await bank.archiveAssessment(actorOf(req), workspaceParam(req), idParam(req)));
  });

  r.post(`${base}/assessment-invites`, write, async (req, res) => {
    res.status(201).json(await attempts.invite(actorOf(req), workspaceParam(req), parse(inviteBody, req.body)));
  });
  r.get(`${base}/assessment-invites`, read, async (req, res) => {
    res.json(await attempts.list(actorOf(req), workspaceParam(req), parse(inviteListQuery, req.query)));
  });
  r.get(`${base}/assessment-invites/:id`, read, async (req, res) => {
    res.json(await attempts.detail(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/assessment-invites/:id/cancel`, write, async (req, res) => {
    res.json(await attempts.cancel(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/assessment-invites/:id/extend`, write, async (req, res) => {
    res.json(await attempts.extend(actorOf(req), workspaceParam(req), idParam(req), parse(extendBody, req.body)));
  });
  r.post(`${base}/assessment-invites/:id/resend`, write, async (req, res) => {
    res.json(await attempts.resend(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.post(`${base}/assessment-invites/:id/grade`, write, async (req, res) => {
    res.json(await attempts.grade(actorOf(req), workspaceParam(req), idParam(req), parse(gradeBody, req.body)));
  });
  r.post(`${base}/assessment-invites/:id/regrade`, write, async (req, res) => {
    res.json(await attempts.regrade(actorOf(req), workspaceParam(req), idParam(req)));
  });
  r.get(`${base}/assessment-invites/:id/files/:questionId`, read, async (req, res) => {
    const file = await attempts.openAnswerFile(actorOf(req), workspaceParam(req), idParam(req), parseUuidParam(req.params.questionId));
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`);
    file.stream.pipe(res);
  });

  const { proctoring } = deps;
  if (proctoring) {
    r.get(`${base}/assessment-invites/:id/proctoring`, read, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await proctoring.review(actorOf(req), workspaceParam(req), idParam(req)));
    });
    r.get(`${base}/assessment-invites/:id/proctoring/snapshots/:snapshotId`, read, async (req, res) => {
      const file = await proctoring.openSnapshot(actorOf(req), workspaceParam(req), idParam(req), parseUuidParam(req.params.snapshotId));
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `inline; filename="${file.fileName}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      file.stream.pipe(res);
    });
  }

  const { live } = deps;
  if (live) {
    r.get(`${base}/proctoring/live`, read, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await live.live(actorOf(req), workspaceParam(req), parse(liveQuery, req.query)));
    });
    r.post(`${base}/assessment-invites/:id/proctoring/actions`, write, async (req, res) => {
      res.status(201).json(await live.act(actorOf(req), workspaceParam(req), idParam(req), parse(proctorActionBody, req.body)));
    });
  }

  const { analytics } = deps;
  if (analytics) {
    r.get(`${base}/assessment-analytics`, read, async (req, res) => {
      res.json(await analytics.overview(actorOf(req), workspaceParam(req), parse(assessmentAnalyticsQuery, req.query)));
    });
    r.get(`${base}/assessments/:id/analytics`, read, async (req, res) => {
      res.json(await analytics.report(actorOf(req), workspaceParam(req), idParam(req), parse(assessmentAnalyticsQuery, req.query)));
    });
    r.get(`${base}/assessments/:id/analytics/export`, read, async (req, res) => {
      const file = await analytics.export(actorOf(req), workspaceParam(req), idParam(req), parse(assessmentAnalyticsExportQuery, req.query));
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(file.body);
    });
    r.get(`${base}/assessment-invites/:id/report`, read, async (req, res) => {
      res.json(await analytics.attemptReport(actorOf(req), workspaceParam(req), idParam(req)));
    });
  }
  return r;
}

/** Candidate-facing attempt API; mounted at `/api/v1/careers` before the careers router. */
export function createAssessmentsPublicRouter(deps: {
  attempts: AssessmentAttemptsService;
  auth: CandidateAuthService;
  files: PeopleFileStore;
  code?: CodeExecutionService;
  idempotent?: RequestHandler;
  proctoring?: ProctoringService;
  snapshotLimit?: RequestHandler;
  live?: LiveProctoringService;
  heartbeatLimit?: RequestHandler;
}): Router {
  const r = Router();
  const once = deps.idempotent ?? passThrough;
  const { attempts } = deps;

  r.get('/code/languages', async (_req, res) => {
    if (!deps.code) throw new NotFoundError('Languages');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(await deps.code.languages());
  });

  const tokenRef = (req: Request): InviteRef => {
    const token = String(req.params.token ?? '');
    if (!/^[a-f0-9]{64}$/.test(token)) throw new NotFoundError('Assessment');
    return { token };
  };
  const accountRef = (req: Request): InviteRef => ({ inviteId: parseUuidParam(req.params.id), accountId: req.candidate?.accountId ?? '' });

  const mount = (prefix: string, baseRef: (req: Request) => InviteRef, guard: RequestHandler[]) => {
    const ref = (req: Request): InviteRef => {
      const key = req.get('x-attempt-session');
      return key && /^[A-Za-z0-9_-]{16,64}$/.test(key) ? { ...baseRef(req), sessionKey: key } : baseRef(req);
    };
    r.get(prefix, ...guard, async (req, res) => {
      res.json(await attempts.view(ref(req)));
    });
    r.post(`${prefix}/start`, ...guard, async (req, res) => {
      res.json(await attempts.start(ref(req)));
    });
    r.put(`${prefix}/answers/:questionId`, ...guard, async (req, res) => {
      res.json(await attempts.saveAnswer(ref(req), parseUuidParam(req.params.questionId), parse(answerBody, req.body)));
    });
    r.post(`${prefix}/answers/:questionId/file`, ...guard, deps.files.single, async (req, res) => {
      res.json(await attempts.uploadAnswer(ref(req), parseUuidParam(req.params.questionId), req.file));
    });
    r.post(`${prefix}/run`, ...guard, async (req, res) => {
      const body = parse(candidateRunBody, req.body);
      res.json(await attempts.run(ref(req), body.questionId, body));
    });
    r.post(`${prefix}/integrity`, ...guard, async (req, res) => {
      res.json(await attempts.recordIntegrity(ref(req), parse(integrityBody, req.body)));
    });
    r.post(`${prefix}/submit`, ...guard, once, async (req, res) => {
      res.json(await attempts.submit(ref(req)));
    });
    const { proctoring } = deps;
    if (proctoring) {
      r.post(`${prefix}/proctoring/consent`, ...guard, async (req, res) => {
        res.json(await proctoring.consent(ref(req), parse(proctoringConsentBody, req.body)));
      });
      r.post(`${prefix}/proctoring/snapshots`, ...guard, deps.snapshotLimit ?? passThrough, deps.files.single, async (req, res) => {
        res.status(201).json(await proctoring.snapshot(ref(req), req.file, parse(proctoringSnapshotMeta, req.body ?? {})));
      });
    }
    const { live } = deps;
    if (live) {
      r.post(`${prefix}/proctoring/heartbeat`, ...guard, deps.heartbeatLimit ?? passThrough, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await live.heartbeat(ref(req), parse(heartbeatBody, req.body), { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null }));
      });
    }
  };

  r.get('/me/assessments', deps.auth.required, async (req, res) => {
    res.json(await attempts.candidateList(req.candidate?.accountId ?? ''));
  });
  mount('/me/assessments/:id', accountRef, [deps.auth.required]);
  mount('/assessments/:token', tokenRef, []);
  return r;
}
