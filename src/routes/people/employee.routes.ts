import { Router } from 'express';

import type { EmployeeController } from '../../controllers/people/employee.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';

/** Mounted under `/workspaces/:workspaceId/people` (see `PeopleRoutes`). */
export class EmployeeRoutes {
  readonly router: Router;

  constructor(controller: EmployeeController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });

    const slug = 'people.employees';
    const read = permit.require(slug, AccessLevel.READ).handler;
    const write = permit.require(slug, AccessLevel.WRITE).handler;
    const update = permit.require(slug, AccessLevel.UPDATE).handler;
    const remove = permit.require(slug, AccessLevel.DELETE).handler;

    this.router.get('/org-chart', permit.require('people.org-chart', AccessLevel.READ).handler, controller.orgChart);

    this.router.get(
      '/headcount/departments',
      permit.require('people.departments', AccessLevel.READ).handler,
      controller.headcount('department'),
    );
    this.router.get(
      '/headcount/designations',
      permit.require('people.designations', AccessLevel.READ).handler,
      controller.headcount('designation'),
    );

    // Static paths first so `:employeeId` never swallows them.
    this.router.get('/employees', read, controller.list);
    this.router.get('/employees/options', read, controller.options);
    this.router.get('/employees/stats', read, controller.stats);
    this.router.get('/employees/export', read, controller.exportCsv);
    const selfRead = permit.require('people.my-profile', AccessLevel.READ).handler;
    const selfWrite = permit.require('people.my-profile', AccessLevel.WRITE).handler;

    this.router.get('/employees/me', selfRead, controller.me);
    this.router.post('/employees/me/ensure', selfWrite, controller.ensureMe);
    this.router.patch('/employees/me', selfWrite, controller.updateMe);
    this.router.get('/employees/importable', write, controller.importable);
    this.router.post('/employees/import', write, controller.importMembers);
    this.router.post('/employees', write, controller.create);
    this.router.get('/employees/:employeeId', read, controller.get);
    this.router.get('/employees/:employeeId/overview', read, controller.overview);
    this.router.get('/employees/:employeeId/timeline', read, controller.timeline);
    this.router.patch('/employees/:employeeId', update, controller.update);
    this.router.delete('/employees/:employeeId', remove, controller.remove);
  }
}
