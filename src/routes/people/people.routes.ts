import { Router } from 'express';

import type { RequireAuthMiddleware } from '../../middleware/require-auth.middleware.js';
import type { RecruitModule } from '../../recruit/composition.js';
import type { WorkflowService } from '../../services/people/workflow.service.js';

/** Background passes the People module owns (started with the server). */
export type PeopleJobs = { start(): void; stop(): void };

/**
 * Everything HR lives under `/api/v1/workspaces/:workspaceId/people`.
 * Each domain contributes one router; auth is applied once here and each
 * domain router applies its own `permit.require(<people.slug>, level)` gates.
 */
export class PeopleRoutes {
  readonly router: Router;
  workflows: WorkflowService | null = null;

  constructor(
    requireAuth: RequireAuthMiddleware,
    domains: readonly Router[],
    /** Recruiting platform (careers site, realtime, schedulers) wired alongside People. */
    readonly recruit: RecruitModule | null = null,
    readonly jobs: PeopleJobs | null = null,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.use(requireAuth.handler);
    for (const domain of domains) {
      this.router.use(domain);
    }
  }
}
