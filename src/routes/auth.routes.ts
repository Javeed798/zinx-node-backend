import { Router } from 'express';

import type { AuthController } from '../controllers/auth.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class AuthRoutes {
  readonly router: Router;

  constructor(
    controller: AuthController,
    requireAuth: RequireAuthMiddleware,
  ) {
    this.router = Router();
    this.router.post('/signup', controller.signup);
    this.router.post('/verify-email', controller.verifyEmail);
    this.router.post('/resend-verification', controller.resendVerification);
    this.router.post('/login', controller.login);
    this.router.post('/refresh', controller.refresh);
    this.router.post('/forgot-password', controller.forgotPassword);
    this.router.post('/reset-password', controller.resetPassword);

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
