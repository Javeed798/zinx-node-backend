import { Router } from 'express';

import type { TeamController } from '../controllers/team.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class TeamRoutes {
  readonly router: Router;
  readonly publicRouter: Router;

  constructor(
    controller: TeamController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.publicRouter = Router();
    this.publicRouter.get('/teams/invitations/preview', controller.preview);
    this.publicRouter.post('/teams/invitations/respond', controller.respondToken);

    this.router = Router();
    this.router.use(requireAuth.handler);

    this.router.post('/teams/invitations/:id/accept', controller.accept);
    this.router.post('/teams/invitations/:id/decline', controller.decline);

    const read = permit.require('people.teams', AccessLevel.READ).handler;
    const write = permit.require('people.teams', AccessLevel.WRITE).handler;

    const update = permit.require('people.teams', AccessLevel.UPDATE).handler;

    this.router.get('/workspaces/:workspaceId/teams/overview', read, controller.overview);
    this.router.get('/workspaces/:workspaceId/teams', read, controller.list);
    this.router.post('/workspaces/:workspaceId/teams', write, controller.create);
    this.router.get('/workspaces/:workspaceId/teams/:teamId', read, controller.get);
    this.router.patch('/workspaces/:workspaceId/teams/:teamId', update, controller.update);
    this.router.delete('/workspaces/:workspaceId/teams/:teamId', update, controller.archive);
    this.router.post('/workspaces/:workspaceId/teams/:teamId/members', update, controller.addMember);
    this.router.patch('/workspaces/:workspaceId/teams/:teamId/members/:userId', update, controller.updateMember);
    this.router.delete('/workspaces/:workspaceId/teams/:teamId/members/:userId', read, controller.removeMember);
    this.router.post('/workspaces/:workspaceId/teams/:teamId/invitations', read, controller.invite);
    this.router.post('/workspaces/:workspaceId/teams/:teamId/projects', read, controller.link);
    this.router.delete('/workspaces/:workspaceId/teams/:teamId/projects/:projectId', read, controller.unlink);
  }
}
