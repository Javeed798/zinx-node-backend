import { Router } from 'express';

import type { ManpowerController } from '../../controllers/people/manpower.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { MANPOWER_SLUG } from '../../services/people/manpower.service.js';

export class ManpowerRoutes {
  readonly router: Router;

  constructor(controller: ManpowerController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(MANPOWER_SLUG, AccessLevel.READ).handler;
    const write = permit.require(MANPOWER_SLUG, AccessLevel.UPDATE).handler;
    const base = '/manpower-plans';
    this.router.get(base, read, controller.list);
    this.router.post(base, write, controller.create);
    this.router.get(`${base}/:planId`, read, controller.get);
    this.router.patch(`${base}/:planId`, write, controller.patch);
    this.router.delete(`${base}/:planId`, write, controller.remove);
  }
}
