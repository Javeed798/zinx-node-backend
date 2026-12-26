import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

describe('health and probes', () => {
  it('GET /health/live reports the process is alive', async () => {
    const res = await h.anon.get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('alive');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('GET /health/ready reports postgres up once the instance is ready', async () => {
    const res = await h.anon.get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ready', checks: { postgres: 'up' } });
  });

  it('GET /health returns the service health summary', async () => {
    const res = await h.anon.get('/health');
    expect(res.status).toBe(200);
    expect(res.body.checks.postgres).toBe('up');
  });
});

describe('global HTTP behaviour', () => {
  it('unknown routes return a problem+json 404 with a request id', async () => {
    const res = await h.as(h.admin).get('/api/v1/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.body).toMatchObject({ status: 404 });
    expect(typeof res.body.requestId).toBe('string');
  });

  it('does not reveal unknown /api/v1 routes to anonymous callers', async () => {
    const res = await h.anon.get('/api/v1/definitely-not-a-route');
    expect(res.status).toBe(401);
  });

  it('unknown routes outside /api/v1 are a plain 404', async () => {
    const res = await h.anon.get('/definitely-not-a-route');
    expect(res.status).toBe(404);
  });

  it('does not advertise the framework', async () => {
    const res = await h.anon.get('/health/live');
    expect(res.headers.get('x-powered-by')).toBeNull();
  });

  it('rejects a malformed Authorization header', async () => {
    const res = await h.anon.get('/api/v1/auth/me', { authorization: 'Token abc' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a forged bearer token', async () => {
    const res = await h.anon.get('/api/v1/auth/me', { authorization: 'Bearer not.a.jwt' });
    expect(res.status).toBe(401);
  });
});
