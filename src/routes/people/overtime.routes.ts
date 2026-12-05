import { Router } from 'express';

import type { OvertimeController } from '../../controllers/people/time/overtime.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { OVERTIME_SLUG } from '../../services/people/time/time-access.js';

/** Mounted under `/workspaces/:workspaceId/people` at `/overtime`. */
export class OvertimeRoutes {
  readonly router: Router;

  constructor(overtime: OvertimeController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(OVERTIME_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(OVERTIME_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/overtime';

    r.get(`${base}/summary`, read, overtime.summary);
    r.get(`${base}/alerts`, read, overtime.alerts);
    r.put(`${base}/threshold/:employeeId`, hr, overtime.setThreshold);

    r.get(base, read, overtime.list);
    r.post(base, read, overtime.create);
    r.get(`${base}/:requestId`, read, overtime.get);
    r.post(`${base}/:requestId/approve`, read, overtime.approve);
    r.post(`${base}/:requestId/reject`, read, overtime.reject);
    r.post(`${base}/:requestId/cancel`, read, overtime.cancel);
  }
}
