import type { AddressInfo } from 'node:net';

import express from 'express';
import { describe, expect, it } from 'vitest';

import { User } from '../../src/entities/user.js';
import { createPortalPublicRouter } from '../../src/supply/routes/portal.routes.js';
import type { VendorPortalService } from '../../src/supply/services/portal.service.js';

describe('supplier invitation acceptance', () => {
  it('returns the standard session shape without credential material', async () => {
    const clock = { now: () => new Date() };
    const user = User.register({ email: 'invitee@supply.test', passwordHash: 'argon2-secret-hash', firstName: 'Ina', lastName: 'Vite' }, clock as never);
    const portal = {
      acceptInvite: async () => ({
        tokens: { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900, tokenType: 'Bearer' as const },
        user,
        organization: null,
        workspace: null,
        onboarding: 'organization' as const,
        roleIds: [],
        isSuper: false,
        isOrgAdmin: false,
        canInvite: false,
      }),
    } as unknown as VendorPortalService;

    const app = express();
    app.use(express.json());
    app.use('/public', createPortalPublicRouter(portal));
    const server = app.listen(0);
    try {
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/public/invites/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'a'.repeat(32), password: 'long-enough-password' }),
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toContain('argon2-secret-hash');
      const body = JSON.parse(text) as { accessToken: string; refreshToken: string; user: { email: string }; organization: unknown; onboarding: string };
      expect(body.accessToken).toBe('access');
      expect(body.refreshToken).toBe('refresh');
      expect(body.user.email).toBe('invitee@supply.test');
      expect(body.organization).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
