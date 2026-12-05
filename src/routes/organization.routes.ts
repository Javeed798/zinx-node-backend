import { Router } from 'express';

import type { OrganizationController } from '../controllers/organization.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class OrganizationRoutes {
  readonly router: Router;

  constructor(
    controller: OrganizationController,
    requireAuth: RequireAuthMiddleware,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);
    this.router.get('/me', controller.getMine);
    this.router.get('/me/people', controller.listPeople);
    this.router.post('/', controller.create);
    this.router.patch('/me', controller.updateMine);
  }
}
