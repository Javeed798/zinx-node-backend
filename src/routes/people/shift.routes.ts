import { Router } from 'express';

import type { ShiftController } from '../../controllers/people/time/shift.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { SHIFTS_SLUG } from '../../services/people/time/time-access.js';

/** Mounted under `/workspaces/:workspaceId/people` at `/shifts`. */
export class ShiftRoutes {
  readonly router: Router;

  constructor(shifts: ShiftController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(SHIFTS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(SHIFTS_SLUG, AccessLevel.UPDATE).handler;
    const remove = permit.require(SHIFTS_SLUG, AccessLevel.DELETE).handler;
    const r = this.router;
    const base = '/shifts';

    r.get(`${base}/roster`, read, shifts.roster);
    r.post(`${base}/rotate`, hr, shifts.rotate);

    r.get(`${base}/swaps`, read, shifts.listSwaps);
    r.post(`${base}/swaps`, read, shifts.createSwap);
    r.post(`${base}/swaps/:swapId/approve`, read, shifts.approveSwap);
    r.post(`${base}/swaps/:swapId/reject`, read, shifts.rejectSwap);
    r.post(`${base}/swaps/:swapId/cancel`, read, shifts.cancelSwap);

    r.get(base, read, shifts.list);
    r.post(base, hr, shifts.create);
    r.get(`${base}/:shiftId`, read, shifts.get);
    r.patch(`${base}/:shiftId`, hr, shifts.update);
    r.delete(`${base}/:shiftId`, remove, shifts.remove);
    r.post(`${base}/:shiftId/assign`, hr, shifts.assign);
    r.post(`${base}/:shiftId/unassign`, hr, shifts.unassign);
  }
}
