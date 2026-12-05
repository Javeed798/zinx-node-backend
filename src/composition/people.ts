import type { Router } from 'express';

import { createExtendedModule } from './people-extended.js';
import { createLeaveModule } from './people-leave.js';
import { createTimeModule } from './people-time.js';
import { createWorkflowModule } from './people-workflows.js';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import { EmployeeController } from '../controllers/people/employee.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { OutboxRelay } from '../platform/messaging/outbox.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { EmployeeRoutes } from '../routes/people/employee.routes.js';
import { PeopleRoutes } from '../routes/people/people.routes.js';
import type { InvitationService } from '../services/invitation.service.js';
import type { OptionService } from '../services/option.service.js';
import { EmployeeService } from '../services/people/employee.service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { PeopleNotifier } from '../services/people/people-notifier.js';
import { AnnouncementController } from '../controllers/people/announcement.controller.js';
import { NotificationController } from '../controllers/people/notification.controller.js';
import { WorkplaceController } from '../controllers/people/workplace.controller.js';
import { AnnouncementRoutes } from '../routes/people/announcement.routes.js';
import { NotificationRoutes } from '../routes/people/notification.routes.js';
import { WorkplaceRoutes } from '../routes/people/workplace.routes.js';
import { AnnouncementService } from '../services/people/announcement.service.js';
import { NotificationService } from '../services/people/notification.service.js';
import { WorkplaceService } from '../services/people/workplace.service.js';
import { DashboardRoutes } from '../routes/people/dashboard.routes.js';
import { ManpowerRoutes } from '../routes/people/manpower.routes.js';
import { ManpowerController } from '../controllers/people/manpower.controller.js';
import { DashboardService } from '../services/people/dashboard.service.js';
import { ManpowerService } from '../services/people/manpower.service.js';
import type { PeopleFileStore } from '../services/people/file-store.js';

export type PeopleDeps = {
  readonly sql: UnitOfWork;
  readonly peopleFiles: PeopleFileStore;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly mailer: Mailer;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly optionService: OptionService;
  readonly invitations: InvitationService;
  readonly outbox: OutboxRelay;
};

/**
 * Composition for the whole People (HR) module. Every domain builds its
 * service + controller + router here and pushes the router onto `domains`.
 */
export function createPeopleRoutes(deps: PeopleDeps): PeopleRoutes {
  const access = new PeopleAccess(deps.permissions);
  const notifier = new PeopleNotifier(deps.outbox);
  const domains: Router[] = [];

  // --- Workplace (locations + holidays), announcements, notifications --------
  domains.push(
    new WorkplaceRoutes(new WorkplaceController(new WorkplaceService(deps.sql, access)), deps.permit).router,
    new AnnouncementRoutes(
      new AnnouncementController(new AnnouncementService(deps.sql, access, notifier)),
      deps.permit,
    ).router,
    new NotificationRoutes(new NotificationController(new NotificationService(deps.sql, access)), deps.permit).router,
    new DashboardRoutes(new DashboardService(deps.sql, access), deps.permit).router,
    new ManpowerRoutes(new ManpowerController(new ManpowerService(deps.sql, access)), deps.permit).router,
  );

  // --- Onboarding / offboarding workflows + employee documents ---------------
  const workflowModule = createWorkflowModule({
    sql: deps.sql,
    permit: deps.permit,
    access,
    notifier,
    files: deps.peopleFiles,
  });
  domains.push(...workflowModule.routers);

  const employeeService = new EmployeeService(deps.sql, access, deps.invitations, workflowModule.workflows);

  // --- Employees & directory (after workflows: auto-starts onboarding on create) -
  domains.push(new EmployeeRoutes(new EmployeeController(employeeService), deps.permit).router);

  // --- Leave management (types/policies, requests, balances, accruals, ...) --
  domains.push(...createLeaveModule({ sql: deps.sql, permit: deps.permit, access, notifier }).routers);

  // --- Time (attendance, shifts, timesheets, overtime) -----------------------
  domains.push(
    ...createTimeModule({ sql: deps.sql, permit: deps.permit, access, notifier, employees: employeeService }).routers,
  );

  // --- Extended People (lifecycle, recruitment, performance, finance, ops) ---
  domains.push(...createExtendedModule({ sql: deps.sql, permit: deps.permit, access, notifier }).routers);

  // --- DOMAIN-REGISTRATIONS (append new domains above this line) -------------
  void notifier; // handed to domains that raise notifications

  return new PeopleRoutes(deps.requireAuth, domains);
}
