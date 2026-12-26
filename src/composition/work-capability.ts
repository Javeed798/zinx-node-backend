import type { DataSource } from 'typeorm';

import type { Logger } from '../common/logger.js';
import { WorkCapabilityController } from '../controllers/work-capability.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { WorkCapabilityRoutes } from '../routes/work-capability.routes.js';
import { WorkCapabilityService } from '../services/work-capability.service.js';
import { WorkPlanningService } from '../services/work-planning.service.js';
import type { WorkspaceNotificationDispatch } from '../services/workspace-notification-dispatch.js';

export function createWorkCapabilityModule(deps: {
  dataSource: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  notifications: WorkspaceNotificationDispatch;
}) {
  const orm = new OrmUnitOfWork(deps.dataSource, deps.logger);
  const service = new WorkCapabilityService(orm, deps.notifications);
  const planning = new WorkPlanningService(orm);
  const routes = new WorkCapabilityRoutes(new WorkCapabilityController(service, planning), deps.requireAuth, deps.permit);
  let timer: NodeJS.Timeout | null = null;
  return {
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/work', router: routes.router },
      { path: '/api/v1/public/work', router: routes.publicRouter },
      { path: '/api/v1/public/work-intake', router: routes.publicRouter },
    ],
    start() {
      const tick = () => {
        void service.runScheduledWork().catch((error: unknown) => {
          deps.logger.warn({ err: error }, 'work recurrence tick failed');
        });
      };
      tick();
      timer = setInterval(tick, 60_000);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
