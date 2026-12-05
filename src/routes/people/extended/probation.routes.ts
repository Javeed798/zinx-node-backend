import { Router } from 'express';

import type { ProbationController } from '../../../controllers/people/extended/probation.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { PROBATION_SLUG } from '../../../services/people/extended/probation.service.js';

export class ProbationRoutes {
  readonly router: Router;

  constructor(probations: ProbationController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(PROBATION_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(PROBATION_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/probation';

    r.get(`${base}/overview`, read, probations.overview);
    r.get(`${base}/analytics`, hr, probations.analytics);
    r.get(`${base}/export`, hr, probations.export);
    r.get(base, read, probations.list);
    r.post(base, hr, probations.create);
    r.get(`${base}/:probationId`, read, probations.get);
    r.patch(`${base}/:probationId`, read, probations.patch);
    r.post(`${base}/:probationId/complete`, hr, probations.complete);
    r.post(`${base}/:probationId/extend`, hr, probations.extend);
    r.post(`${base}/:probationId/fail`, hr, probations.fail);
    r.post(`${base}/:probationId/cancel`, hr, probations.cancel);
  }
}
