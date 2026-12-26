import { createHash } from 'node:crypto';

import type { Request, RequestHandler, Response } from 'express';

import type { Logger } from '../../common/logger.js';
import { AppError } from '../../errors/app-error.js';
import type { IdempotencyRecord, IdempotencyStore } from './idempotency-store.js';

export const IDEMPOTENCY_HEADER = 'idempotency-key';

/** Stand-in when a router is built without an idempotency store. */
export const passThrough: RequestHandler = (_req, _res, next) => next();
const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{8,128}$/;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Outcomes that describe the request rather than the caller's momentary state are stored and
 * replayed. Auth failures, conflicts, throttling and server errors are released, so a retry
 * with the same key (after refreshing a token or waiting) really runs again.
 */
export function isReplayable(status: number): boolean {
  return status < 500 && ![401, 403, 408, 409, 425, 429].includes(status);
}

/** Deterministic JSON (sorted object keys), so semantically equal bodies hash equally. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export type ExistingKeyDecision =
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'in_progress'; retryAfterSeconds: number }
  | { kind: 'mismatch' };

/** What to do when a key is already known. Pure, so the protocol is unit tested without I/O. */
export function decideExisting(record: IdempotencyRecord, fingerprint: string, now: number): ExistingKeyDecision {
  if (record.fingerprint !== fingerprint) return { kind: 'mismatch' };
  if (record.status === 'completed' && record.responseStatus !== null) return { kind: 'replay', status: record.responseStatus, body: record.responseBody };
  return { kind: 'in_progress', retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntil.getTime() - now) / 1000)) };
}

/** Who the key belongs to: the signed-in staff user or candidate, otherwise the public caller. */
export function defaultIdempotencyIdentity(req: Request): string {
  const actor = req.context?.actor;
  if (actor) return `user:${actor.userId}`;
  const candidate = (req as { candidate?: { accountId?: string } }).candidate;
  if (candidate?.accountId) return `candidate:${candidate.accountId}`;
  return 'public';
}

export type IdempotencyOptions = {
  store: IdempotencyStore;
  logger?: Logger;
  /** How long a running request holds the key before a retry may take it over. */
  leaseMs?: number;
  /** How long completed responses are replayed. */
  ttlMs?: number;
  identity?: (req: Request) => string;
  /** Observability hook: acquired, replayed, in_progress, mismatch, store_error. */
  onOutcome?: (outcome: 'acquired' | 'replayed' | 'in_progress' | 'mismatch' | 'store_error') => void;
};

/**
 * `Idempotency-Key` support for unsafe requests (IETF draft-ietf-httpapi-idempotency-key-header).
 * Without the header the request runs normally, so existing clients are unaffected.
 *
 * - First request: the key is claimed with a lease; the response is stored before it is sent.
 * - Retry, same body: the stored response is replayed (`Idempotent-Replayed: true`).
 * - Retry while the first is still running: 409 with `Retry-After`.
 * - Same key, different body: 422.
 *
 * The key is scoped by identity + method + path, so keys from different users or endpoints never meet.
 */
export function idempotency(options: IdempotencyOptions): RequestHandler {
  const leaseMs = options.leaseMs ?? 60_000;
  const ttlMs = options.ttlMs ?? 24 * 3_600_000;
  const identity = options.identity ?? defaultIdempotencyIdentity;

  return async (req, res, next) => {
    const key = req.get(IDEMPOTENCY_HEADER);
    if (!key || !UNSAFE.has(req.method)) return next();
    if (!KEY_PATTERN.test(key)) {
      return next(new AppError('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8–128 characters of letters, digits, "-", "_", ":" or "."', 400));
    }
    const scope = sha256(`${identity(req)}\n${req.method} ${req.baseUrl}${req.path}`);
    const fingerprint = sha256(stableStringify(req.body ?? null));

    let claim;
    try {
      claim = await options.store.claim(scope, key, fingerprint, leaseMs, ttlMs);
    } catch (error) {
      // The store is an optimisation over at-least-once clients; fail open rather than block writes.
      options.onOutcome?.('store_error');
      options.logger?.warn({ error: String(error) }, 'idempotency store unavailable; running request without de-duplication');
      return next();
    }

    if (claim.kind === 'existing') {
      const decision = decideExisting(claim.record, fingerprint, Date.now());
      options.onOutcome?.(decision.kind === 'replay' ? 'replayed' : decision.kind);
      if (decision.kind === 'mismatch') {
        return next(new AppError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body', 422));
      }
      if (decision.kind === 'in_progress') {
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        return next(new AppError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed', 409, { retryAfterSeconds: decision.retryAfterSeconds }));
      }
      res.setHeader('Idempotent-Replayed', 'true');
      if (decision.status >= 400) res.type('application/problem+json');
      return void res.status(decision.status).json(decision.body);
    }

    options.onOutcome?.('acquired');
    captureResponse(res, options, scope, key, claim.token);
    next();
  };
}

/**
 * Persists the JSON response before it is written, so a client that sees a response can always
 * replay it. Non-JSON responses release the key. A handler that never responds (crash) leaves
 * the key locked until the lease lapses, after which a retry takes it over.
 */
function captureResponse(res: Response, options: IdempotencyOptions, scope: string, key: string, token: string) {
  const send = res.json.bind(res);
  let settled = false;
  res.json = ((body: unknown) => {
    if (settled) return send(body);
    settled = true;
    const status = res.statusCode;
    const persist = isReplayable(status) ? options.store.complete(scope, key, token, status, body) : options.store.release(scope, key, token);
    void persist
      .catch((error: unknown) => options.logger?.warn({ error: String(error) }, 'idempotency: failed to record response'))
      .finally(() => send(body));
    return res;
  }) as Response['json'];
  res.on('finish', () => {
    if (settled) return;
    settled = true;
    void options.store.release(scope, key, token).catch(() => undefined);
  });
}
