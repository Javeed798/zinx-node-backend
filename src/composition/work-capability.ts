import type { DataSource } from 'typeorm';

import type { Logger } from '../common/logger.js';
import { WorkCapabilityController } from '../controllers/work-capability.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';
import { WorkCapabilityRoutes } from '../routes/work-capability.routes.js';
import { WorkCapabilityService } from '../services/work-capability.service.js';
import { WorkPlanningService } from '../services/work-planning.service.js';
import { WorkPmoControlService } from '../services/work-pmo-control.service.js';
import { WorkPmoDeliveryService } from '../services/work-pmo-delivery.service.js';
import { WorkPmoOperateService } from '../services/work-pmo-operate.service.js';
import { WorkPmoService } from '../services/work-pmo.service.js';
import type { WorkspaceNotificationDispatch } from '../services/workspace-notification-dispatch.js';

export function createWorkCapabilityModule(deps: {
  dataSource: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  notifications: WorkspaceNotificationDispatch;
  hasher: PasswordHasher;
}) {
  const orm = new OrmUnitOfWork(deps.dataSource, deps.logger);
  const pmo = new WorkPmoService(orm, deps.hasher, deps.notifications);
  const control = new WorkPmoControlService(orm);
  const operate = new WorkPmoOperateService(orm);
  const delivery = new WorkPmoDeliveryService(orm);
  const service = new WorkCapabilityService(orm, deps.notifications, pmo);
  const planning = new WorkPlanningService(orm, pmo);
  const routes = new WorkCapabilityRoutes(
    new WorkCapabilityController(service, planning, pmo, control, operate, delivery),
    deps.requireAuth,
    deps.permit,
  );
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
        void pmo.runScheduledPmo().catch((error: unknown) => {
          deps.logger.warn({ err: error }, 'work pmo tick failed');
        });
        void control.runScheduledControl().catch((error: unknown) => {
          deps.logger.warn({ err: error }, 'work control tick failed');
        });
        void delivery.runScheduledDelivery().catch((error: unknown) => {
          deps.logger.warn({ err: error }, 'work delivery tick failed');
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
