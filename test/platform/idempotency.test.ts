import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import { AppError } from '../../src/errors/app-error.js';
import { decideExisting, idempotency, isReplayable, stableStringify } from '../../src/platform/http/idempotency.js';
import { MemoryIdempotencyStore } from '../../src/platform/http/idempotency-store.js';

type Harness = { url: string; calls: () => number; release: () => void; server: Server };
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function harness(opts: { status?: number; leaseMs?: number; slow?: boolean } = {}): Promise<Harness> {
  const store = new MemoryIdempotencyStore();
  let calls = 0;
  let gate: (() => void) | null = null;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.context = { actor: req.get('x-user') ? { userId: req.get('x-user') } : null } as never;
    next();
  });
  app.post('/apply', idempotency({ store, leaseMs: opts.leaseMs }), async (req, res) => {
    calls += 1;
    if (opts.slow) await new Promise<void>((resolve) => (gate = resolve));
    if (opts.status && opts.status >= 400) throw new AppError('NOPE', 'nope', opts.status);
    res.status(opts.status ?? 201).json({ id: `app-${calls}`, body: req.body });
  });
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = error as AppError;
    res.status(e.statusCode ?? 500).json({ code: e.code });
  });
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => calls, release: () => gate?.(), server };
}

const post = (h: Harness, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${h.url}/apply`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('idempotency protocol', () => {
  it('hashes bodies independent of key order', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(stableStringify({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(stableStringify({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('stores outcomes that describe the request, releases transient ones', () => {
    for (const s of [200, 201, 400, 404, 422]) expect(isReplayable(s), String(s)).toBe(true);
    for (const s of [401, 403, 409, 429, 500, 503]) expect(isReplayable(s), String(s)).toBe(false);
  });

  it('decides replay, in-progress and mismatch', () => {
    const base = { fingerprint: 'f', status: 'completed' as const, responseStatus: 201, responseBody: { ok: 1 }, lockedUntil: new Date(10_000) };
    expect(decideExisting(base, 'f', 0)).toEqual({ kind: 'replay', status: 201, body: { ok: 1 } });
    expect(decideExisting(base, 'g', 0)).toEqual({ kind: 'mismatch' });
    expect(decideExisting({ ...base, status: 'in_progress', responseStatus: null }, 'f', 2_500)).toEqual({ kind: 'in_progress', retryAfterSeconds: 8 });
  });
});

describe('idempotency middleware', () => {
  it('runs normally without a key', async () => {
    const h = await harness();
    await post(h, { a: 1 });
    await post(h, { a: 1 });
    expect(h.calls()).toBe(2);
  });

  it('replays the first response for a retried key', async () => {
    const h = await harness();
    const first = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0001' });
    const second = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0001' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(await second.json()).toEqual(await first.json());
    expect(h.calls()).toBe(1);
  });

  it('rejects a reused key with a different body', async () => {
    const h = await harness();
    await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0002' });
    const res = await post(h, { job: 'y' }, { 'idempotency-key': 'intent-0002' });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('answers 409 while the first request is still running', async () => {
    const h = await harness({ slow: true });
    const first = post(h, { job: 'x' }, { 'idempotency-key': 'intent-0003' });
    await new Promise((r) => setTimeout(r, 50));
    const concurrent = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0003' });
    expect(concurrent.status).toBe(409);
    expect(concurrent.headers.get('retry-after')).toBeTruthy();
    h.release();
    expect((await first).status).toBe(201);
    expect(h.calls()).toBe(1);
  });

  it('scopes keys per user', async () => {
    const h = await harness();
    await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0004', 'x-user': 'u1' });
    const other = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0004', 'x-user': 'u2' });
    expect(other.headers.get('idempotent-replayed')).toBeNull();
    expect(h.calls()).toBe(2);
  });

  it('lets a retry run again after a transient failure', async () => {
    const h = await harness({ status: 503 });
    await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0005' });
    await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0005' });
    expect(h.calls()).toBe(2);
  });

  it('replays deterministic client errors', async () => {
    const h = await harness({ status: 422 });
    const a = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0006' });
    const b = await post(h, { job: 'x' }, { 'idempotency-key': 'intent-0006' });
    expect([a.status, b.status]).toEqual([422, 422]);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(h.calls()).toBe(1);
  });

  it('rejects malformed keys', async () => {
    const h = await harness();
    const res = await post(h, {}, { 'idempotency-key': 'bad key!' });
    expect(res.status).toBe(400);
    expect(h.calls()).toBe(0);
  });
});
