import { timingSafeEqual } from 'node:crypto';

import { Router } from 'express';

import type { Metrics } from './metrics.js';

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * `GET /metrics` in Prometheus text format. With `METRICS_TOKEN` set, scrapers must send
 * `Authorization: Bearer <token>`. Without it the endpoint is open outside production and
 * disabled in production, so metrics never leak by default.
 */
export function createMetricsRouter(metrics: Metrics, opts: { token: string | null; production: boolean }): Router {
  const r = Router();
  r.get('/', async (req, res) => {
    if (opts.token) {
      const header = req.get('authorization') ?? '';
      if (!header.startsWith('Bearer ') || !sameSecret(header.slice(7), opts.token)) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="metrics"');
        return void res.status(401).end();
      }
    } else if (opts.production) {
      return void res.status(404).end();
    }
    const { contentType, body } = await metrics.render();
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
  });
  return r;
}
