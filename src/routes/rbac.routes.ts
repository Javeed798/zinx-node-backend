import { Router } from 'express';

import type { NavController } from '../controllers/nav.controller.js';
import type { RoleController } from '../controllers/role.controller.js';
import type { UserGrantController } from '../controllers/user-grant.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequirePlatformOwnerMiddleware } from '../middleware/require-platform-owner.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class RbacRoutes {
  readonly router: Router;

  constructor(
    roleController: RoleController,
    navController: NavController,
    userGrantController: UserGrantController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
    requirePlatformOwner: RequirePlatformOwnerMiddleware,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const rolesRead = permit.require('rbac.roles', AccessLevel.READ).handler;
    const rolesWrite = permit.require('rbac.roles', AccessLevel.UPDATE).handler;
    const navRead = permit.require('rbac.nav', AccessLevel.READ).handler;
    const usersRead = permit.require('rbac.users', AccessLevel.READ).handler;
    const usersWrite = permit.require('rbac.users', AccessLevel.UPDATE).handler;

    this.router.get('/roles', rolesRead, roleController.list);
    this.router.post('/roles', rolesWrite, roleController.create);
    this.router.get('/roles/:id/grants', rolesRead, roleController.listGrants);
    this.router.post('/roles/:id/grants', rolesWrite, roleController.setGrant);
    this.router.delete(
      '/roles/:id/grants/:navNodeId',
      rolesWrite,
      roleController.removeGrant,
    );
    this.router.post(
      '/roles/:id/users/:userId',
      rolesWrite,
      roleController.assignUser,
    );
    this.router.delete(
      '/roles/:id/users/:userId',
      rolesWrite,
      roleController.unassignUser,
    );
    this.router.get('/roles/:id', rolesRead, roleController.getById);
    this.router.patch('/roles/:id', rolesWrite, roleController.update);
    this.router.post(
      '/roles/:id/actions/restore',
      rolesWrite,
      roleController.restore,
    );
    this.router.delete('/roles/:id', rolesWrite, roleController.archive);

    const navMutate = requirePlatformOwner.handler;

    this.router.get('/nav-nodes', navRead, navController.listTree);
    this.router.post('/nav-nodes', navMutate, navController.create);
    this.router.post('/nav-nodes/reorder', navMutate, navController.reorder);
    this.router.get('/nav-nodes/:id', navRead, navController.getById);
    this.router.patch('/nav-nodes/:id', navMutate, navController.update);
    this.router.post(
      '/nav-nodes/:id/actions/restore',
      navMutate,
      navController.restore,
    );
    this.router.delete('/nav-nodes/:id', navMutate, navController.archive);

    this.router.get(
      '/users/:userId/roles',
      rolesRead,
      roleController.listForUser,
    );
    this.router.get(
      '/users/:userId/access',
      rolesRead,
      roleController.effectiveAccess,
    );
    this.router.get('/users/:id/grants', usersRead, userGrantController.list);
    this.router.post('/users/:id/grants', usersWrite, userGrantController.setGrant);
    this.router.delete(
      '/users/:id/grants/:navNodeId',
      usersWrite,
      userGrantController.removeGrant,
    );
  }
}
