import { Router } from 'express';

import type { CalendarController } from '../controllers/calendar.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class CalendarRoutes {
  readonly router: Router;

  constructor(
    controller: CalendarController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const read = permit.require('work.calendar', AccessLevel.READ).handler;
    const write = permit.require('work.calendar', AccessLevel.WRITE).handler;
    const update = permit.require('work.calendar', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.calendar', AccessLevel.DELETE).handler;

    this.router.get('/workspaces/:workspaceId/calendar/feed', read, controller.feed);
    this.router.get('/workspaces/:workspaceId/calendar/events/:eventId', read, controller.get);
    this.router.post('/workspaces/:workspaceId/calendar/events', write, controller.create);
    this.router.patch('/workspaces/:workspaceId/calendar/events/:eventId', update, controller.update);
    this.router.post('/workspaces/:workspaceId/calendar/events/:eventId/cancel', update, controller.cancel);
    this.router.delete('/workspaces/:workspaceId/calendar/events/:eventId', remove, controller.remove);
  }
}
