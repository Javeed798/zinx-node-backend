import { Router } from 'express';

import type { SheetController } from '../controllers/sheet.controller.js';
import { createUploadMiddleware } from '../files/upload-middleware.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

const sheetUpload = createUploadMiddleware({
  maxBytes: 12 * 1024 * 1024,
  allowedMimes: new Set([
    'text/csv',
    'text/plain',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
  ]),
});

export class SheetRoutes {
  readonly router: Router;

  constructor(
    controller: SheetController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.use(requireAuth.handler);

    const read = permit.require('work.sheets', AccessLevel.READ).handler;
    const write = permit.require('work.sheets', AccessLevel.WRITE).handler;
    const update = permit.require('work.sheets', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.sheets', AccessLevel.DELETE).handler;

    this.router.get('/', read, controller.desk);
    this.router.post('/', write, controller.create);
    this.router.post('/import', write, sheetUpload, controller.importBook);
    this.router.post('/folders', write, controller.createFolder);
    this.router.patch('/folders/:folderId', write, controller.updateFolder);
    this.router.delete('/folders/:folderId', remove, controller.archiveFolder);
    this.router.get('/:bookId', read, controller.get);
    this.router.patch('/:bookId', write, controller.update);
    this.router.put('/:bookId/workbook', write, controller.save);
    this.router.post('/:bookId/trash', remove, controller.trash);
    this.router.post('/:bookId/restore', write, controller.restore);
    this.router.get('/:bookId/comments', read, controller.comments);
    this.router.post('/:bookId/comments', write, controller.addComment);
    this.router.get('/:bookId/versions', read, controller.versions);
    this.router.post('/:bookId/versions/:versionId/restore', write, controller.restoreVersion);
    this.router.get('/:bookId/export', read, controller.exportFile);
    this.router.get('/:bookId/invites', read, controller.invites);
    this.router.post('/:bookId/invites', write, controller.addInvite);
    this.router.delete('/:bookId/invites/:inviteId', write, controller.removeInvite);
    this.router.get('/:bookId/presence', read, controller.presence);
    this.router.post('/:bookId/presence', read, controller.upsertPresence);
    this.router.get('/:bookId/session', read, controller.session);
    this.router.post('/:bookId/session', write, controller.startSession);
    this.router.delete('/:bookId/session', write, controller.endSession);
    this.router.get('/:bookId/share-links', read, controller.shareLinks);
    this.router.post('/:bookId/share-links', write, controller.addShareLink);
    this.router.delete('/:bookId/share-links/:linkId', write, controller.removeShareLink);
    this.router.get('/:bookId/video', read, controller.currentVideo);
    this.router.post('/:bookId/video', write, controller.startVideo);
    this.router.delete('/:bookId/video', write, controller.endVideo);
  }
}
