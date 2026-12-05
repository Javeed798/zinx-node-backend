import { Router } from 'express';

import type { MeNavController } from '../controllers/me-nav.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class MeRoutes {
  readonly router: Router;

  constructor(controller: MeNavController, requireAuth: RequireAuthMiddleware) {
    this.router = Router();
    this.router.use(requireAuth.handler);
    this.router.get('/nav', controller.nav);
  }
}
