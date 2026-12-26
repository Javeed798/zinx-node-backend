import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { ApprovalsService } from '../../services/people/approvals.service.js';

const inboxQuerySchema = z.object({
  source: z.string().trim().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** `GET /people/approvals` — one inbox across leave, time, expenses, job changes and workflow reviews. */
export class ApprovalsRoutes {
  readonly router: Router;

  constructor(
    private readonly approvals: ApprovalsService,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    // Each source re-checks the caller's level on its own module; the family gate only keeps outsiders out.
    this.router.get('/approvals', permit.requireFamily('people', AccessLevel.READ).handler, this.inbox);
  }

  private inbox = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const parsed = inboxQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    res.status(200).json(await this.approvals.inbox(actorOf(req), workspaceId, parsed.data));
  };
}
