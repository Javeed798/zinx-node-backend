import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { AppError } from '../../src/errors/app-error.js';
import { rateKeys, rateLimit } from '../../src/platform/http/rate-limit.js';
import { gcra, type RatePolicy } from '../../src/platform/ratelimit/gcra.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../../src/platform/ratelimit/rate-limiter.js';
import { RECRUIT_RATE_POLICIES } from '../../src/recruit/http/rate-policies.js';

const policy: RatePolicy = { name: 't', limit: 5, windowMs: 10_000 };

describe('GCRA', () => {
  it('admits a full burst, then one request per interval', () => {
    let tat: number | null = null;
    const results: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = gcra(tat, 0, policy);
      tat = r.tat;
      results.push(r.decision.allowed);
    }
    expect(results).toEqual([true, true, true, true, true, false]);
    const denied = gcra(tat, 0, policy).decision;
    expect(denied.retryAfterMs).toBe(2_000);
    expect(denied.remaining).toBe(0);
    expect(gcra(tat, 1_999, policy).decision.allowed).toBe(false);
    expect(gcra(tat, 2_000, policy).decision.allowed).toBe(true);
  });

  it('reports remaining quota and time to full', () => {
    const first = gcra(null, 0, policy).decision;
    expect(first).toMatchObject({ allowed: true, remaining: 4, resetMs: 2_000 });
  });

  it('refills fully after a quiet window and never banks more than the burst', () => {
    let tat: number | null = null;
    for (let i = 0; i < 5; i += 1) tat = gcra(tat, 0, policy).tat;
    let allowed = 0;
    for (let i = 0; i < 10; i += 1) {
      const r = gcra(tat, 60_000, policy);
      tat = r.tat;
      if (r.decision.allowed) allowed += 1;
    }
    expect(allowed).toBe(5);
  });

  it('charges weighted requests', () => {
    expect(gcra(null, 0, policy, 5).decision.allowed).toBe(true);
    expect(gcra(null, 0, policy, 6).decision.allowed).toBe(false);
  });
});

describe('limiters', () => {
  it('keys are independent per policy and subject', async () => {
    const l = new MemoryRateLimiter(() => 0);
    for (let i = 0; i < 5; i += 1) await l.consume('a', policy);
    expect((await l.consume('a', policy)).allowed).toBe(false);
    expect((await l.consume('b', policy)).allowed).toBe(true);
    expect((await l.consume('a', { ...policy, name: 'other' })).allowed).toBe(true);
  });

  it('bounds memory under a key flood', async () => {
    const l = new MemoryRateLimiter(() => 0, 100);
    for (let i = 0; i < 1_000; i += 1) await l.consume(`k${i}`, policy);
    expect((l as unknown as { tats: Map<string, unknown> }).tats.size).toBeLessThanOrEqual(100);
  });

  it('falls back to per-instance limits when Redis is unreachable', async () => {
    const warnings: string[] = [];
    const logger = { warn: (_f: unknown, m: string) => warnings.push(m), info: () => undefined } as never;
    const redis = new RedisRateLimiter('redis://127.0.0.1:1', new MemoryRateLimiter(() => 0), logger);
    const observed = new ObservedRateLimiter(redis, 'redis');
    for (let i = 0; i < 5; i += 1) expect((await observed.consume('x', policy)).allowed).toBe(true);
    expect((await observed.consume('x', policy)).allowed).toBe(false);
    expect(observed.stats()).toMatchObject({ backend: 'redis', degraded: true, limited: { t: 1 } });
    expect(warnings).toHaveLength(1);
    await observed.close();
  });

  it('keeps recruiting policies sane', () => {
    for (const p of Object.values(RECRUIT_RATE_POLICIES)) {
      expect(p.limit, p.name).toBeGreaterThan(0);
      expect(p.windowMs, p.name).toBeGreaterThanOrEqual(1_000);
    }
    expect(new Set(Object.values(RECRUIT_RATE_POLICIES).map((p) => p.name)).size).toBe(Object.keys(RECRUIT_RATE_POLICIES).length);
  });
});

describe('rate limit middleware', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function serve(...rules: Parameters<typeof rateLimit>[1][]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.context = { actor: null } as never;
      next();
    });
    app.post('/x', rateLimit(new MemoryRateLimiter(), ...rules), (_req, res) => void res.json({ ok: true }));
    app.use((error: AppError, _req: Request, res: Response, _next: NextFunction) => void res.status(error.statusCode).json({ code: error.code, details: error.details }));
    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
    return (body: unknown = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  it('sends RateLimit headers and 429 with Retry-After', async () => {
    const call = await serve({ policy: { name: 'p', limit: 2, windowMs: 60_000 }, key: rateKeys.ip });
    const first = await call();
    expect(first.headers.get('ratelimit-policy')).toBe('"p";q=2;w=60');
    expect(first.headers.get('ratelimit')).toBe('"p";r=1;t=30');
    await call();
    const third = await call();
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('30');
    expect(await third.json()).toMatchObject({ code: 'RATE_LIMITED', details: { policy: 'p', retryAfterSeconds: 30 } });
  });

  it('limits per body field independently of IP and skips when absent', async () => {
    const call = await serve({ policy: { name: 'email', limit: 1, windowMs: 60_000 }, key: rateKeys.bodyField('email') });
    expect((await call({ email: 'A@x.io' })).status).toBe(200);
    expect((await call({ email: 'a@x.io ' })).status).toBe(429);
    expect((await call({ email: 'b@x.io' })).status).toBe(200);
    expect((await call({})).status).toBe(200);
    expect((await call({})).status).toBe(200);
  });
});
