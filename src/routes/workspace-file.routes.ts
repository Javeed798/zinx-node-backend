import { Router } from 'express';

import type { WorkspaceFileController } from '../controllers/workspace-file.controller.js';
import { workspaceFileUpload } from '../files/upload-middleware.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class WorkspaceFileRoutes {
  readonly router: Router;

  constructor(
    controller: WorkspaceFileController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const read = permit.require('work.files', AccessLevel.READ).handler;
    const write = permit.require('work.files', AccessLevel.WRITE).handler;
    const remove = permit.require('work.files', AccessLevel.DELETE).handler;

    const base = '/workspaces/:workspaceId/files';
    this.router.get(base, read, controller.list);
    this.router.post(base, write, workspaceFileUpload, controller.upload);
    this.router.get(`${base}/:fileId/content`, read, controller.content);
    this.router.delete(`${base}/:fileId`, remove, controller.remove);
  }
}
