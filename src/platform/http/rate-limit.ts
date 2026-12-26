import { createHash } from 'node:crypto';

import type { Request, RequestHandler, Response } from 'express';

import { RateLimitError } from '../../errors/rate-limit-error.js';
import type { RateDecision, RatePolicy } from '../ratelimit/gcra.js';
import type { RateLimiter } from '../ratelimit/rate-limiter.js';

/** Returns the subject to limit, or null to skip this rule (e.g. no email in the body). */
export type RateKey = (req: Request) => string | null;

/**
 * Subjects are hashed before they reach the store: IP addresses and emails are personal data,
 * and the limiter only needs equality.
 */
const digest = (value: string) => createHash('sha256').update(value).digest('base64url').slice(0, 22);

export const rateKeys = {
  ip: ((req) => `ip:${digest(req.ip ?? req.socket.remoteAddress ?? 'unknown')}`) as RateKey,
  /** Signed-in candidate, else the client IP. */
  candidate: ((req) => {
    const accountId = (req as { candidate?: { accountId?: string } }).candidate?.accountId;
    return accountId ? `cand:${accountId}` : rateKeys.ip(req);
  }) as RateKey,
  /** Signed-in staff user, else the client IP. */
  user: ((req) => {
    const userId = req.context?.actor?.userId;
    return userId ? `user:${userId}` : rateKeys.ip(req);
  }) as RateKey,
  /** A route parameter, e.g. the attempt token or id (one budget per attempt, whoever sends). */
  param:
    (name: string): RateKey =>
    (req) => {
      const value = req.params?.[name];
      return typeof value === 'string' && value ? `${name}:${digest(value)}` : null;
    },
  /** A normalised body field, e.g. the email being signed in to (blunts distributed credential stuffing). */
  bodyField:
    (field: string): RateKey =>
    (req) => {
      const value = (req.body as Record<string, unknown> | undefined)?.[field];
      return typeof value === 'string' && value.trim() ? `${field}:${digest(value.trim().toLowerCase())}` : null;
    },
};

export type RateRuleSpec = { policy: RatePolicy; key: RateKey; cost?: number };

/**
 * Structured fields per draft-ietf-httpapi-ratelimit-headers: `RateLimit-Policy` describes the
 * quota, `RateLimit` the current state. The most constrained rule is reported.
 */
function setHeaders(res: Response, policy: RatePolicy, decision: RateDecision) {
  res.setHeader('RateLimit-Policy', `"${policy.name}";q=${policy.limit};w=${Math.ceil(policy.windowMs / 1000)}`);
  res.setHeader('RateLimit', `"${policy.name}";r=${decision.remaining};t=${Math.ceil(decision.resetMs / 1000)}`);
}

/**
 * Express middleware enforcing one or more rules (e.g. per IP and per account). All rules are
 * evaluated so each one sees the traffic; the request is refused if any rule refuses it.
 */
export function rateLimit(limiter: RateLimiter, ...rules: RateRuleSpec[]): RequestHandler {
  return async (req, res, next) => {
    let tightest: { policy: RatePolicy; decision: RateDecision } | null = null;
    let refused: { policy: RatePolicy; decision: RateDecision } | null = null;
    for (const rule of rules) {
      const subject = rule.key(req);
      if (!subject) continue;
      const decision = await limiter.consume(subject, rule.policy, rule.cost);
      if (!decision.allowed && (!refused || decision.retryAfterMs > refused.decision.retryAfterMs)) refused = { policy: rule.policy, decision };
      if (!tightest || decision.remaining / rule.policy.limit < tightest.decision.remaining / tightest.policy.limit) tightest = { policy: rule.policy, decision };
    }
    const report = refused ?? tightest;
    if (report) setHeaders(res, report.policy, report.decision);
    if (refused) {
      const seconds = Math.max(1, Math.ceil(refused.decision.retryAfterMs / 1000));
      res.setHeader('Retry-After', String(seconds));
      return next(new RateLimitError('RATE_LIMITED', 'Too many requests. Please wait a moment and try again.', { policy: refused.policy.name, retryAfterSeconds: seconds }));
    }
    next();
  };
}
