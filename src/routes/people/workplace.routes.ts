import { Router } from 'express';

import type { WorkplaceController } from '../../controllers/people/workplace.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';

/** Locations + holiday calendar. Mounted under `/workspaces/:workspaceId/people`. */
export class WorkplaceRoutes {
  readonly router: Router;

  constructor(controller: WorkplaceController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });

    const locations = (level: number) => permit.require('people.locations', level).handler;
    const holidays = (level: number) => permit.require('people.holidays', level).handler;

    this.router.get('/locations', locations(AccessLevel.READ), controller.listLocations);
    this.router.post('/locations', locations(AccessLevel.WRITE), controller.createLocation);
    this.router.patch('/locations/:locationId', locations(AccessLevel.UPDATE), controller.updateLocation);
    this.router.delete('/locations/:locationId', locations(AccessLevel.UPDATE), controller.deleteLocation);

    this.router.get('/holidays', holidays(AccessLevel.READ), controller.listHolidays);
    this.router.post('/holidays', holidays(AccessLevel.UPDATE), controller.createHoliday);
    this.router.patch('/holidays/:holidayId', holidays(AccessLevel.UPDATE), controller.updateHoliday);
    this.router.delete('/holidays/:holidayId', holidays(AccessLevel.UPDATE), controller.deleteHoliday);
  }
}
