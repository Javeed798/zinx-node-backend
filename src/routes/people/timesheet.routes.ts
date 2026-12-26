import { Router } from 'express';

import type { TimesheetController } from '../../controllers/people/time/timesheet.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { TIMESHEETS_SLUG } from '../../services/people/time/time-access.js';

/** Mounted under `/workspaces/:workspaceId/people` at `/timesheets`. */
export class TimesheetRoutes {
  readonly router: Router;

  constructor(timesheets: TimesheetController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.requireAny([TIMESHEETS_SLUG, 'work.timesheets'], AccessLevel.READ).handler;
    const r = this.router;
    const base = '/timesheets';

    r.get(`${base}/week`, read, timesheets.week);
    r.get(`${base}/report`, read, timesheets.report);
    r.get(`${base}/tasks/options`, read, timesheets.taskOptions);
    r.post(`${base}/entries`, read, timesheets.createEntry);
    r.patch(`${base}/entries/:entryId`, read, timesheets.updateEntry);
    r.delete(`${base}/entries/:entryId`, read, timesheets.deleteEntry);
    r.post(`${base}/submit`, read, timesheets.submit);

    r.get(base, read, timesheets.list);
    r.get(`${base}/:sheetId`, read, timesheets.get);
    r.post(`${base}/:sheetId/approve`, read, timesheets.approve);
    r.post(`${base}/:sheetId/reject`, read, timesheets.reject);
  }
}
