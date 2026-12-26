import express, { Router } from 'express';

import type { AuthController } from '../controllers/auth.controller.js';
import type { SsoController } from '../controllers/sso.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class AuthRoutes {
  readonly router: Router;

  constructor(
    controller: AuthController,
    requireAuth: RequireAuthMiddleware,
    sso: SsoController,
  ) {
    this.router = Router();
    this.router.get('/sso/discover', sso.discover);
    this.router.get('/sso/start', sso.start);
    this.router.post('/sso/saml/acs', express.urlencoded({ extended: false, limit: '2mb' }), sso.samlAcs);
    this.router.get('/sso/saml/metadata', sso.metadata);
    this.router.get('/sso/oidc/callback', sso.oidcCallback);
    this.router.post('/sso/exchange', sso.exchange);
    this.router.get('/sso/config', requireAuth.handler, sso.adminConfig);
    this.router.put('/sso/oidc-secret', requireAuth.handler, sso.setOidcSecret);

    this.router.post('/signup', controller.signup);
    this.router.post('/verify-email', controller.verifyEmail);
    this.router.post('/resend-verification', controller.resendVerification);
    this.router.post('/login', controller.login);
    this.router.post('/refresh', controller.refresh);
    this.router.post('/forgot-password', controller.forgotPassword);
    this.router.post('/reset-password', controller.resetPassword);
    this.router.post('/mfa/login', controller.mfaLogin);
    this.router.post('/mfa/enroll/start', controller.mfaEnrollStart);
    this.router.post('/mfa/enroll/finish', controller.mfaEnrollFinish);

    this.router.get('/mfa', requireAuth.handler, controller.mfaStatus);
    this.router.post('/mfa/setup', requireAuth.handler, controller.mfaSetup);
    this.router.post('/mfa/confirm', requireAuth.handler, controller.mfaConfirm);
    this.router.post('/mfa/disable', requireAuth.handler, controller.mfaDisable);
    this.router.post('/mfa/recovery-codes', requireAuth.handler, controller.mfaRecoveryCodes);
    this.router.delete('/mfa/users/:userId', requireAuth.handler, controller.mfaReset);

    this.router.post('/logout', requireAuth.handler, controller.logout);
    this.router.post('/logout-all', requireAuth.handler, controller.logoutAll);
    this.router.get('/me', requireAuth.handler, controller.me);
    this.router.patch('/me', requireAuth.handler, controller.updateMe);
    this.router.post(
      '/change-password',
      requireAuth.handler,
      controller.changePassword,
    );
    this.router.get('/sessions', requireAuth.handler, controller.listSessions);
    this.router.delete(
      '/sessions/:id',
      requireAuth.handler,
      controller.revokeSession,
    );
  }
}
