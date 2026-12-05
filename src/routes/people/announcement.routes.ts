import { Router } from 'express';

import type { AnnouncementController } from '../../controllers/people/announcement.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';

export class AnnouncementRoutes {
  readonly router: Router;

  constructor(controller: AnnouncementController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const gate = (level: number) => permit.require('people.announcements', level).handler;

    this.router.get('/announcements', gate(AccessLevel.READ), controller.list);
    this.router.post('/announcements', gate(AccessLevel.UPDATE), controller.create);
    this.router.get('/announcements/:announcementId', gate(AccessLevel.READ), controller.get);
    this.router.patch('/announcements/:announcementId', gate(AccessLevel.UPDATE), controller.update);
    this.router.delete('/announcements/:announcementId', gate(AccessLevel.UPDATE), controller.remove);
  }
}
