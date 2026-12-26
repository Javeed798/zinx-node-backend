import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { Router } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import { createProbeRouter, Lifecycle } from '../../src/platform/observability/lifecycle.js';
import { Metrics, routeLabel } from '../../src/platform/observability/metrics.js';
import { createMetricsRouter } from '../../src/platform/observability/metrics.routes.js';
import { childTrace, formatTraceparent, parseTraceparent } from '../../src/platform/observability/trace-context.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function listen(app: express.Express) {
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('trace context', () => {
  const header = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  it('parses and continues a W3C traceparent with a new span', () => {
    expect(parseTraceparent(header)).toEqual({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentSpanId: '00f067aa0ba902b7', sampled: true });
    const child = childTrace(header);
    expect(child.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(child.parentSpanId).toBe('00f067aa0ba902b7');
    expect(child.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.spanId).not.toBe('00f067aa0ba902b7');
    expect(formatTraceparent(child)).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  it('rejects malformed and all-zero ids, starting a fresh trace', () => {
    for (const bad of ['garbage', `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', undefined]) {
      expect(parseTraceparent(bad)).toBeNull();
    }
    const fresh = childTrace('garbage');
    expect(fresh.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(fresh.parentSpanId).toBeNull();
  });
});

describe('metrics', () => {
  it('labels routes by template and collapses ids', async () => {
    const m = new Metrics({}, false);
    const app = express();
    app.use(m.http());
    const people = Router({ mergeParams: true });
    people.get('/recruit/candidates/:id', (_req, res) => void res.json({}));
    app.use('/api/v1/workspaces/:workspaceId/people', people);
    const url = await listen(app);
    await fetch(`${url}/api/v1/workspaces/8a3c6f7e-1b2d-4c5e-9f00-112233445566/people/recruit/candidates/abc`);
    await fetch(`${url}/no/such/path/123`);
    const { body } = await m.render();
    expect(body).toContain('route="/api/v1/workspaces/:id/people/recruit/candidates/:id"');
    expect(body).toContain('route="unmatched"');
    expect(body).not.toContain('8a3c6f7e');
  });

  it('collects pull gauges at scrape time and tolerates failing collectors', async () => {
    const m = new Metrics({ service: 'test' }, false);
    let depth = 3;
    m.gauge('queue_depth', 'depth', () => depth);
    m.gauge('by_state', 'states', () => [{ labels: { state: 'a' }, value: 1 }], ['state']);
    m.gauge('broken', 'throws', () => {
      throw new Error('db down');
    });
    m.onRateLimited('careers.auth');
    let { body } = await m.render();
    expect(body).toContain('queue_depth{service="test"} 3');
    expect(body).toContain('by_state{state="a",service="test"} 1');
    expect(body).toContain('rate_limit_refusals_total{policy="careers.auth",service="test"} 1');
    expect(body).toContain('broken{service="test"} Nan');
    depth = 7;
    ({ body } = await m.render());
    expect(body).toContain('queue_depth{service="test"} 7');
  });

  it('protects /metrics with a bearer token and hides it in production by default', async () => {
    const m = new Metrics({}, false);
    const app = express();
    app.use('/open', createMetricsRouter(m, { token: null, production: false }));
    app.use('/prod', createMetricsRouter(m, { token: null, production: true }));
    app.use('/tok', createMetricsRouter(m, { token: 's3cret', production: true }));
    const url = await listen(app);
    expect((await fetch(`${url}/open`)).status).toBe(200);
    expect((await fetch(`${url}/prod`)).status).toBe(404);
    expect((await fetch(`${url}/tok`)).status).toBe(401);
    expect((await fetch(`${url}/tok`, { headers: { authorization: 'Bearer wrong!' } })).status).toBe(401);
    expect((await fetch(`${url}/tok`, { headers: { authorization: 'Bearer s3cret' } })).status).toBe(200);
  });
});

describe('alert rules', () => {
  it('only reference metrics the API exports', async () => {
    const { readFileSync } = await import('node:fs');
    const { parse } = await import('yaml');
    const doc = parse(readFileSync(new URL('../../ops/prometheus/zinx-api-alerts.yml', import.meta.url), 'utf8')) as {
      groups: { rules: { alert: string; expr: string }[] }[];
    };
    const m = new Metrics({}, true);
    for (const name of ['db_pool_connections', 'process_ready', 'rate_limit_degraded', 'recruit_mail_outbox', 'recruit_mail_outbox_oldest_due_seconds', 'recruit_webhook_deliveries', 'recruit_job_failures', 'recruit_calendar_connections', 'recruit_text_outbox']) {
      m.gauge(name, name, () => 0);
    }
    const exported = new Set((await m.registry.getMetricsAsJSON()).map((x) => x.name));
    const rules = doc.groups.flatMap((g) => g.rules);
    expect(rules.length).toBeGreaterThan(5);
    for (const rule of rules) {
      const referenced = [...rule.expr.matchAll(/\b([a-z][a-z0-9_]+(?:_total|_seconds|_connections|_ready|_degraded|_outbox|_deliveries|_failures))(?:_bucket|_count|_sum)?\b/g)].map((x) => x[1]!);
      expect(referenced.length, rule.alert).toBeGreaterThan(0);
      for (const name of referenced) expect(exported.has(name), `${rule.alert} uses ${name}`).toBe(true);
    }
  });
});

describe('probes', () => {
  it('is live always, ready only when started, required deps are up, and not draining', async () => {
    const lifecycle = new Lifecycle();
    let pg = true;
    const probes = {
      required: [{ name: 'postgres' as const, ping: async () => pg }],
      optional: [{ name: 'redis' as const, ping: async () => false }],
    };
    const app = express();
    app.use('/health', createProbeRouter(lifecycle, probes, 200));
    const url = await listen(app);
    const ready = () => fetch(`${url}/health/ready`);

    expect((await fetch(`${url}/health/live`)).status).toBe(200);
    expect((await ready()).status).toBe(503);
    lifecycle.markReady();
    const ok = await ready();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'ready', checks: { postgres: 'up', redis: 'down' } });
    pg = false;
    expect((await ready()).status).toBe(503);
    pg = true;
    lifecycle.beginDrain();
    const draining = await ready();
    expect(draining.status).toBe(503);
    expect(await draining.json()).toMatchObject({ state: 'draining' });
    expect((await fetch(`${url}/health/live`)).status).toBe(200);
  });

  it('times out hanging probes', async () => {
    const lifecycle = new Lifecycle();
    lifecycle.markReady();
    const app = express();
    app.use('/health', createProbeRouter(lifecycle, { required: [{ name: 'postgres', ping: () => new Promise<boolean>(() => undefined) }] }, 100));
    const url = await listen(app);
    const started = Date.now();
    expect((await fetch(`${url}/health/ready`)).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
