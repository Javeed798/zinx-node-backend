import { Router } from 'express';

import type { NotificationController } from '../../controllers/people/notification.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';

export class NotificationRoutes {
  readonly router: Router;

  constructor(controller: NotificationController, _permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });

    // A person's own inbox. Workspace membership is checked in the service.
    // Static paths before `:notificationId`.
    this.router.get('/notifications', controller.list);
    this.router.get('/notifications/unread-count', controller.unreadCount);
    this.router.get('/notifications/stream', controller.stream);
    this.router.post('/notifications/read-all', controller.markAllRead);
    this.router.delete('/notifications/read', controller.clearRead);
    this.router.post('/notifications/:notificationId/read', controller.markRead);
    this.router.delete('/notifications/:notificationId', controller.remove);
  }
}
