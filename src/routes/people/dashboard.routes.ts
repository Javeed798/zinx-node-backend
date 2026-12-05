import { Router, type Request, type Response } from 'express';

import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { DashboardService } from '../../services/people/dashboard.service.js';

export class DashboardRoutes {
  readonly router: Router;

  constructor(
    private readonly dashboard: DashboardService,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.get('/dashboard', permit.require('people.dashboard', AccessLevel.READ).handler, this.overview);
  }

  private overview = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    res.status(200).json(await this.dashboard.overview(actorOf(req), workspaceId));
  };
}
