import { Router } from 'express';

import type { WhiteboardController } from '../controllers/whiteboard.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class WhiteboardRoutes {
  readonly router: Router;
  /** Token-authorised guest routes; mount before any router that applies requireAuth to all of /api/v1. */
  readonly publicRouter: Router;

  constructor(
    controller: WhiteboardController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.publicRouter = Router();

    this.publicRouter.get('/share/whiteboards/:token', controller.publicShare);
    this.publicRouter.patch('/share/whiteboards/:token/document', controller.publicSave);

    this.router.use(requireAuth.handler);
    const read = permit.require('work.whiteboards', AccessLevel.READ).handler;
    const write = permit.require('work.whiteboards', AccessLevel.WRITE).handler;
    const update = permit.require('work.whiteboards', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.whiteboards', AccessLevel.DELETE).handler;

    const boards = '/workspaces/:workspaceId/whiteboards';
    const board = `${boards}/:whiteboardId`;

    this.router.get('/workspaces/:workspaceId/whiteboard-templates', read, controller.templates);
    this.router.post('/workspaces/:workspaceId/whiteboard-templates', write, controller.addTemplate);
    this.router.delete('/workspaces/:workspaceId/whiteboard-templates/:templateId', remove, controller.removeTemplate);

    this.router.get('/workspaces/:workspaceId/board-integrations', read, controller.integrations);
    this.router.post('/workspaces/:workspaceId/board-integrations', write, controller.addIntegration);
    this.router.patch('/workspaces/:workspaceId/board-integrations/:integrationId', update, controller.patchIntegration);
    this.router.delete('/workspaces/:workspaceId/board-integrations/:integrationId', remove, controller.removeIntegration);

    this.router.get(boards, read, controller.list);
    this.router.post(boards, write, controller.create);
    this.router.get(board, read, controller.get);
    this.router.patch(board, update, controller.update);
    this.router.delete(board, remove, controller.remove);

    this.router.get(`${board}/invites`, read, controller.invites);
    this.router.post(`${board}/invites`, write, controller.addInvite);
    this.router.delete(`${board}/invites/:inviteId`, remove, controller.removeInvite);

    this.router.get(`${board}/comments`, read, controller.comments);
    this.router.post(`${board}/comments`, write, controller.addComment);
    this.router.patch(`${board}/comments/:commentId`, update, controller.patchComment);
    this.router.delete(`${board}/comments/:commentId`, remove, controller.removeComment);

    this.router.get(`${board}/presence`, read, controller.presence);
    this.router.post(`${board}/presence`, update, controller.upsertPresence);

    this.router.get(`${board}/revisions`, read, controller.revisions);
    this.router.post(`${board}/revisions`, write, controller.addRevision);

    this.router.get(`${board}/assumptions`, read, controller.assumptions);
    this.router.post(`${board}/assumptions`, write, controller.addAssumption);
    this.router.patch(`${board}/assumptions/:assumptionId`, update, controller.patchAssumption);
    this.router.delete(`${board}/assumptions/:assumptionId`, remove, controller.removeAssumption);

    this.router.get(`${board}/facilitation`, read, controller.facilitation);
    this.router.post(`${board}/facilitation`, write, controller.addFacilitation);
    this.router.patch(`${board}/facilitation/:facilitationId`, update, controller.patchFacilitation);
    this.router.post(`${board}/facilitation/:facilitationId/votes`, write, controller.vote);

    this.router.get(`${board}/share-links`, read, controller.shareLinks);
    this.router.post(`${board}/share-links`, write, controller.addShareLink);
    this.router.delete(`${board}/share-links/:linkId`, remove, controller.removeShareLink);

    this.router.get(`${board}/video`, read, controller.currentVideo);
    this.router.post(`${board}/video`, write, controller.startVideo);

    this.router.get(`${board}/exports`, read, controller.exports);
    this.router.post(`${board}/exports`, write, controller.addExport);

    this.router.get(`${board}/diagram-sources`, read, controller.diagramSources);
    this.router.post(`${board}/diagram-sources`, write, controller.addDiagramSource);
    this.router.patch(`${board}/diagram-sources/:sourceId`, update, controller.patchDiagramSource);
    this.router.delete(`${board}/diagram-sources/:sourceId`, remove, controller.removeDiagramSource);

    this.router.get(`${board}/imports`, read, controller.imports);
    this.router.post(`${board}/imports`, write, controller.addImport);
  }
}
