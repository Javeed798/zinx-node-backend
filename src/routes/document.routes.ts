import { Router } from 'express';

import type { DocumentController } from '../controllers/document.controller.js';
import { docImageUpload } from '../files/upload-middleware.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class DocumentRoutes {
  readonly router: Router;

  constructor(
    controller: DocumentController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const read = permit.require('work.docs', AccessLevel.READ).handler;
    const write = permit.require('work.docs', AccessLevel.WRITE).handler;
    const update = permit.require('work.docs', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.docs', AccessLevel.DELETE).handler;

    this.router.post('/workspaces/:workspaceId/doc-assets', write, docImageUpload, controller.upload);
    this.router.get('/workspaces/:workspaceId/doc-assets/:assetId', read, controller.asset);

    this.router.get('/workspaces/:workspaceId/docs', read, controller.desk);
    this.router.post('/workspaces/:workspaceId/docs', write, controller.create);
    this.router.get('/workspaces/:workspaceId/docs/:documentId', read, controller.get);
    this.router.patch('/workspaces/:workspaceId/docs/:documentId', update, controller.update);
    this.router.get('/workspaces/:workspaceId/docs/:documentId/comments', read, controller.comments);
    this.router.post('/workspaces/:workspaceId/docs/:documentId/comments', write, controller.addComment);
    this.router.post('/workspaces/:workspaceId/docs/:documentId/trash', remove, controller.trash);
    this.router.post('/workspaces/:workspaceId/docs/:documentId/restore', update, controller.restore);

    this.router.post('/workspaces/:workspaceId/doc-folders', write, controller.createFolder);
    this.router.patch('/workspaces/:workspaceId/doc-folders/:folderId', update, controller.updateFolder);
    this.router.delete('/workspaces/:workspaceId/doc-folders/:folderId', remove, controller.archiveFolder);
  }
}
