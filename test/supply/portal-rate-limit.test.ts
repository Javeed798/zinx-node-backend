import type { AddressInfo } from 'node:net';

import express, { type ErrorRequestHandler } from 'express';
import { describe, expect, it } from 'vitest';

import { AppError } from '../../src/errors/app-error.js';
import { rateKeys, rateLimit } from '../../src/platform/http/rate-limit.js';
import { MemoryRateLimiter } from '../../src/platform/ratelimit/rate-limiter.js';
import { createPortalPublicRouter } from '../../src/supply/routes/portal.routes.js';
import type { VendorPortalService } from '../../src/supply/services/portal.service.js';

const KEY = 'k'.repeat(24);
const body = (email: string) => ({ name: 'Acme Supplies', email, contactName: 'Ada' });

describe('public supplier portal rate limits', () => {
  it('refuses registrations past the per-email quota with 429 and Retry-After', async () => {
    let created = 0;
    const portal = {
      register: async () => ({ vendorId: `v${++created}` }),
      registrationInfo: async () => ({ open: true }),
    } as unknown as VendorPortalService;
    const limiter = new MemoryRateLimiter();
    const app = express();
    app.use(express.json());
    app.use(
      '/public',
      createPortalPublicRouter(portal, {
        register: rateLimit(limiter, { policy: { name: 'reg-email', limit: 2, windowMs: 60_000 }, key: rateKeys.bodyField('email') }),
      }),
    );
    app.use(((err, _req, res, _next) => {
      res.status(err instanceof AppError ? err.statusCode : 500).json({ code: (err as AppError).code });
    }) as ErrorRequestHandler);

    const server = app.listen(0);
    try {
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/public/register/${KEY}`;
      const post = (email: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body(email)) });

      expect((await post('a@x.test')).status).toBe(201);
      expect((await post('A@X.test ')).status).toBe(201);
      const refused = await post('a@x.test');
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(created).toBe(2);
      expect((await post('other@x.test')).status).toBe(201);
    } finally {
      server.close();
    }
  });
});
