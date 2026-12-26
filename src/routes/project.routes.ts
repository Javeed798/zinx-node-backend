import { Router } from 'express';

import type { ProjectController } from '../controllers/project.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class ProjectRoutes {
  readonly router: Router;

  constructor(
    controller: ProjectController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();

    this.router.get('/projects/invitations/preview', controller.preview);
    this.router.post('/projects/invitations/respond', controller.respond);

    this.router.use(requireAuth.handler);

    this.router.get('/notifications', controller.notifications);
    this.router.post('/notifications/:id/read', controller.markRead);
    this.router.post('/projects/invitations/:id/accept', controller.accept);
    this.router.post('/projects/invitations/:id/decline', controller.decline);
    this.router.get('/workspaces/:workspaceId/pins', controller.pins);
    this.router.put('/workspaces/:workspaceId/pins', controller.replacePins);

    const read = permit.require('work.projects', AccessLevel.READ).handler;
    const write = permit.require('work.projects', AccessLevel.WRITE).handler;
    const update = permit.require('work.projects', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.projects', AccessLevel.DELETE).handler;

    this.router.get('/workspaces/:workspaceId/overview', read, controller.overview);
    this.router.get('/workspaces/:workspaceId/search', read, controller.search);
    this.router.get('/workspaces/:workspaceId/board', read, controller.board);
    this.router.get('/workspaces/:workspaceId/invitations', read, controller.workspaceInvitations);
    this.router.get('/workspaces/:workspaceId/projects', read, controller.list);
    this.router.post('/workspaces/:workspaceId/projects', write, controller.create);
    this.router.get('/workspaces/:workspaceId/projects/:projectId', read, controller.get);
    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/activity',
      read,
      controller.activity,
    );
    this.router.patch('/workspaces/:workspaceId/projects/:projectId', update, controller.update);
    this.router.delete('/workspaces/:workspaceId/projects/:projectId', remove, controller.archive);
    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/members',
      read,
      controller.members,
    );
    this.router.get('/workspaces/:workspaceId/projects/:projectId/teams', read, controller.teams);
    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/candidates',
      read,
      controller.candidates,
    );
    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/invitations',
      read,
      controller.invitations,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/invitations',
      read,
      controller.invite,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/invitations/:invitationId/revoke',
      read,
      controller.revokeInvitation,
    );

    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/tasks',
      read,
      controller.listTasks,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/tasks',
      write,
      controller.createTask,
    );
    this.router.get(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId',
      read,
      controller.getTask,
    );
    this.router.patch(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId',
      update,
      controller.updateTask,
    );
    this.router.delete(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId',
      remove,
      controller.removeTask,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/checks',
      write,
      controller.addCheck,
    );
    this.router.patch(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/checks/:checkId',
      update,
      controller.editCheck,
    );
    this.router.delete(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/checks/:checkId',
      remove,
      controller.removeCheck,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/comments',
      write,
      controller.addTaskComment,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/attachments',
      write,
      controller.attachTaskFile,
    );
    this.router.post(
      '/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/:action',
      update,
      controller.markTask,
    );
  }
}
