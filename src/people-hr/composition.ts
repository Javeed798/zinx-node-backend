import type { Router } from 'express';

import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { WorkflowTaskService } from '../services/people/workflow-task.service.js';
import { WorkforceAnalyticsService } from './analytics.service.js';
import { CoreHrService } from './core.service.js';
import { GrowthHrService } from './growth.service.js';
import { registerHrApprovalSources, registerHrListeners } from './integrations.js';
import type { HrDeps } from './kit.js';
import { LifecycleHrService } from './lifecycle.service.js';
import { PayHrService } from './pay.service.js';
import { RelationsHrService } from './relations.service.js';
import { HrSuiteRoutes } from './routes.js';

export type HrSuiteModule = {
  readonly routers: Router[];
  /** Daily: expiring employee documents raise compliance items. */
  readonly relations: RelationsHrService;
};

/** HR suite: core HR, lifecycle extras, growth, employee relations, pay and workforce planning. */
export function createHrSuiteModule(deps: HrDeps & { permit: RequirePermissionFactory; tasks: WorkflowTaskService }): HrSuiteModule {
  const services = {
    core: new CoreHrService(deps),
    lifecycle: new LifecycleHrService(deps),
    growth: new GrowthHrService(deps),
    relations: new RelationsHrService(deps),
    pay: new PayHrService(deps),
    analytics: new WorkforceAnalyticsService(deps),
  };
  registerHrApprovalSources();
  registerHrListeners({ tasks: deps.tasks, growth: services.growth });
  return { routers: [new HrSuiteRoutes(services, deps.permit).router], relations: services.relations };
}
