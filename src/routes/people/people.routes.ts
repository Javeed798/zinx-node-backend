import { Router } from 'express';

import type { RequireAuthMiddleware } from '../../middleware/require-auth.middleware.js';

/**
 * Everything HR lives under `/api/v1/workspaces/:workspaceId/people`.
 * Each domain contributes one router; auth is applied once here and each
 * domain router applies its own `permit.require(<people.slug>, level)` gates.
 */
export class PeopleRoutes {
  readonly router: Router;

  constructor(requireAuth: RequireAuthMiddleware, domains: readonly Router[]) {
    this.router = Router({ mergeParams: true });
    this.router.use(requireAuth.handler);
    for (const domain of domains) {
      this.router.use(domain);
    }
  }
}
