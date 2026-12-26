import { Router } from 'express';

import type { InvitationController } from '../controllers/invitation.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class InvitationRoutes {
  readonly router: Router;

  constructor(
    controller: InvitationController,
    requireAuth: RequireAuthMiddleware,
  ) {
    this.router = Router();

    this.router.get('/preview/:token', controller.preview);
    this.router.post('/:token/accept', controller.accept);

    this.router.get('/', requireAuth.handler, controller.list);
    this.router.post('/', requireAuth.handler, controller.create);
    this.router.post('/:id/resend', requireAuth.handler, controller.resend);
    this.router.delete('/:id', requireAuth.handler, controller.revoke);
  }
}
