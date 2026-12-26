import { type NextFunction, type Request, type RequestHandler, type Response, Router } from 'express';
import { passThrough } from '../../platform/http/idempotency.js';
import { z } from 'zod';

import { parse } from '../../controllers/people/leave-parse.js';
import { parsePatch } from './patch.js';
import { RateLimitError } from '../../errors/rate-limit-error.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { CandidateAuthService } from '../careers/candidate-auth.service.js';
import type { CareersService } from '../careers/careers.service.js';
import type { CandidatePortalService } from '../careers/portal.service.js';
import {
  alertBody,
  applyBody,
  candidateLoginBody,
  candidateRegisterBody,
  careersSearchQuery,
  googleLoginBody,
  interviewResponseBody,
  linkedinLoginBody,
  profileBody,
  refreshBody,
} from '../schemas.js';

/** Fixed-window limiter keyed by IP + bucket; enough to blunt credential stuffing on a single node. */
function rateLimit(bucket: string, max: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = `${bucket}:${req.ip ?? 'unknown'}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt < now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
      next();
      return;
    }
    entry.count += 1;
    if (entry.count > max) {
      next(new RateLimitError('RATE_LIMITED', 'Too many requests. Please wait a moment and try again.'));
      return;
    }
    next();
  };
}

const id = (req: Request, name = 'id') => parseUuidParam(req.params[name], name);
const ua = (req: Request) => req.get('user-agent') ?? null;
const accountOf = (req: Request) => (req.candidate as { accountId: string }).accountId;

const emailBody = z.object({ email: z.string().trim().toLowerCase().email().max(254) });
const tokenBody = z.object({ token: z.string().min(20).max(200) });
const resetBody = z.object({ token: z.string().min(20).max(200), password: z.string().min(8).max(128) });
const changePasswordBody = z.object({ currentPassword: z.string().max(128).optional(), password: z.string().min(8).max(128) });
const resumePatch = z.object({ label: z.string().trim().min(1).max(120).optional(), isPrimary: z.boolean().optional() });
const withdrawBody = z.object({ reason: z.string().trim().max(1000).nullable().optional() });
const readBody = z.object({ ids: z.union([z.literal('all'), z.array(z.string().uuid()).max(200)]) });

export type CareersRouteDeps = {
  auth: CandidateAuthService;
  careers: CareersService;
  portal: CandidatePortalService;
  files: PeopleFileStore;
  /** Extra signed-in routers mounted under `/me` (auth already applied). */
  meRouters?: Router[];
  /** `Idempotency-Key` middleware for side-effecting candidate actions. */
  idempotent?: RequestHandler;
  /** Cluster-wide rate limits; without them the in-process fallback limiter is used for auth. */
  limits?: Partial<Record<'auth' | 'loginPerEmail' | 'mail' | 'search' | 'apply' | 'upload', RequestHandler>>;
};

/** Mounted at `/api/v1/careers`. Public marketplace + candidate identity + candidate portal. */
export function createCareersRouter(deps: CareersRouteDeps): Router {
  const r = Router();
  const { auth, careers, portal } = deps;
  const once = deps.idempotent ?? passThrough;
  const limits = deps.limits ?? {};
  const authLimit = limits.auth ?? rateLimit('candidate-auth', 30, 10 * 60_000);
  const mailLimit = limits.mail ?? rateLimit('candidate-mail', 6, 10 * 60_000);
  const loginLimit = limits.loginPerEmail ?? passThrough;
  const searchLimit = limits.search ?? passThrough;
  const applyLimit = limits.apply ?? passThrough;
  const uploadLimit = limits.upload ?? passThrough;

  // --- Public marketplace -------------------------------------------------------
  r.get('/config', (_req, res) => {
    const p = auth.providers;
    res.json({ google: p.google, googleClientId: p.googleClientId, linkedin: p.linkedin, linkedinClientId: p.linkedinClientId, linkedinRedirectUri: p.linkedinRedirectUri });
  });
  r.get('/home', auth.optional, async (req, res) => {
    res.json(await careers.home(req.candidate?.accountId ?? null));
  });
  r.get('/jobs', searchLimit, auth.optional, async (req, res) => {
    res.json(await careers.search(parse(careersSearchQuery, req.query), req.candidate?.accountId ?? null));
  });
  r.get('/suggest', searchLimit, async (req, res) => {
    res.json(await careers.suggest(typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : ''));
  });
  r.get('/jobs/:id', auth.optional, async (req, res) => {
    res.json(await careers.job({ id: id(req) }, req.candidate?.accountId ?? null, req.query.preview !== '1'));
  });
  r.get('/companies', async (req, res) => {
    res.json(await careers.companies(typeof req.query.q === 'string' ? req.query.q : undefined));
  });
  r.get('/companies/:slug', auth.optional, async (req, res) => {
    res.json(await careers.company(String(req.params.slug).slice(0, 80), req.candidate?.accountId ?? null));
  });
  r.get('/companies/:slug/jobs/:jobSlug', auth.optional, async (req, res) => {
    res.json(await careers.job({ companySlug: String(req.params.slug), jobSlug: String(req.params.jobSlug) }, req.candidate?.accountId ?? null, true));
  });

  // --- Candidate identity ------------------------------------------------------------
  r.post('/auth/register', authLimit, async (req, res) => {
    res.status(201).json(await auth.register(parse(candidateRegisterBody, req.body), ua(req)));
  });
  r.post('/auth/login', authLimit, loginLimit, async (req, res) => {
    res.json(await auth.login(parse(candidateLoginBody, req.body), ua(req)));
  });
  r.post('/auth/google', authLimit, async (req, res) => {
    res.json(await auth.google(parse(googleLoginBody, req.body).credential, ua(req)));
  });
  r.post('/auth/linkedin', authLimit, async (req, res) => {
    const body = parse(linkedinLoginBody, req.body);
    res.json(await auth.linkedin(body.code, body.redirectUri, ua(req)));
  });
  r.post('/auth/refresh', async (req, res) => {
    res.json(await auth.refresh(parse(refreshBody, req.body).refreshToken, ua(req)));
  });
  r.post('/auth/logout', async (req, res) => {
    await auth.logout((req.body as { refreshToken?: string } | undefined)?.refreshToken);
    res.status(204).end();
  });
  r.post('/auth/forgot', mailLimit, async (req, res) => {
    res.json(await auth.forgotPassword(parse(emailBody, req.body).email));
  });
  r.post('/auth/reset', authLimit, async (req, res) => {
    const body = parse(resetBody, req.body);
    res.json(await auth.resetPassword(body.token, body.password));
  });
  r.post('/auth/verify', authLimit, async (req, res) => {
    res.json(await auth.verifyEmail(parse(tokenBody, req.body).token));
  });

  // --- Candidate portal (signed in) -------------------------------------------------
  const me = Router();
  me.use(auth.required);
  me.get('/', async (req, res) => {
    res.json(await auth.me(accountOf(req)));
  });
  me.post('/verify/resend', mailLimit, async (req, res) => {
    await auth.resendVerification(accountOf(req));
    res.json({ ok: true });
  });
  me.post('/password', authLimit, async (req, res) => {
    const body = parse(changePasswordBody, req.body);
    res.json(await auth.changePassword(accountOf(req), body.currentPassword, body.password));
  });
  me.delete('/', async (req, res) => {
    res.json(await auth.deleteAccount(accountOf(req)));
  });
  me.get('/dashboard', async (req, res) => {
    res.json(await portal.dashboard(accountOf(req)));
  });
  me.get('/profile', async (req, res) => {
    res.json(await portal.profile(accountOf(req)));
  });
  me.patch('/profile', async (req, res) => {
    res.json(await portal.updateProfile(accountOf(req), parse(profileBody, req.body)));
  });
  me.get('/recommended', async (req, res) => {
    res.json(await careers.recommended(accountOf(req), 30));
  });

  me.get('/resumes', async (req, res) => {
    res.json(await portal.resumes(accountOf(req)));
  });
  me.post('/resumes', uploadLimit, deps.files.single, async (req, res) => {
    const body = (req.body ?? {}) as { label?: string; apply?: string; kind?: string };
    res.status(201).json(
      await portal.uploadResume(accountOf(req), req.file, {
        label: body.label?.slice(0, 120) || undefined,
        applyToProfile: body.apply !== 'false',
        kind: body.kind === 'document' ? 'document' : 'resume',
      }),
    );
  });
  me.patch('/resumes/:id', async (req, res) => {
    res.json(await portal.updateResume(accountOf(req), id(req), parse(resumePatch, req.body)));
  });
  me.delete('/resumes/:id', async (req, res) => {
    res.json(await portal.deleteResume(accountOf(req), id(req)));
  });
  me.get('/resumes/:id/file', async (req, res) => {
    const file = await portal.openResume(accountOf(req), id(req));
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(file.fileName)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    file.stream.pipe(res);
  });

  me.post('/jobs/:id/apply', applyLimit, once, async (req, res) => {
    res.status(201).json(await portal.apply(accountOf(req), id(req), parse(applyBody, req.body)));
  });
  me.get('/applications', async (req, res) => {
    res.json(await portal.applications(accountOf(req)));
  });
  me.get('/applications/:id', async (req, res) => {
    res.json(await portal.application(accountOf(req), id(req)));
  });
  me.post('/applications/:id/withdraw', async (req, res) => {
    res.json(await portal.withdraw(accountOf(req), id(req), parse(withdrawBody, req.body ?? {}).reason));
  });

  me.get('/interviews', async (req, res) => {
    res.json(await portal.interviews(accountOf(req)));
  });
  me.post('/interviews/:id/respond', async (req, res) => {
    res.json(await portal.respondInterview(accountOf(req), id(req), parse(interviewResponseBody, req.body)));
  });

  me.get('/saved', async (req, res) => {
    res.json(await portal.saved(accountOf(req)));
  });
  me.put('/saved/:id', async (req, res) => {
    res.json(await portal.save(accountOf(req), id(req)));
  });
  me.delete('/saved/:id', async (req, res) => {
    res.json(await portal.unsave(accountOf(req), id(req)));
  });

  me.get('/alerts', async (req, res) => {
    res.json(await portal.alerts(accountOf(req)));
  });
  me.post('/alerts', async (req, res) => {
    res.status(201).json(await portal.createAlert(accountOf(req), parse(alertBody, req.body)));
  });
  me.patch('/alerts/:id', async (req, res) => {
    res.json(await portal.updateAlert(accountOf(req), id(req), parsePatch(alertBody.partial(), req.body)));
  });
  me.delete('/alerts/:id', async (req, res) => {
    res.json(await portal.deleteAlert(accountOf(req), id(req)));
  });

  me.get('/notifications', async (req, res) => {
    res.json(await portal.notifications(accountOf(req), req.query.unread === '1'));
  });
  me.post('/notifications/read', async (req, res) => {
    res.json(await portal.markRead(accountOf(req), parse(readBody, req.body).ids));
  });

  for (const sub of deps.meRouters ?? []) me.use(sub);
  r.use('/me', me);
  return r;
}
