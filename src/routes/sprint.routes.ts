import { Router } from 'express';

import type { SprintController } from '../controllers/sprint.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class SprintRoutes {
  readonly router: Router;

  constructor(
    controller: SprintController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const read = permit.require('work.sprints', AccessLevel.READ).handler;
    const write = permit.require('work.sprints', AccessLevel.WRITE).handler;
    const update = permit.require('work.sprints', AccessLevel.UPDATE).handler;

    this.router.get('/workspaces/:workspaceId/sprints/overview', read, controller.overview);
    this.router.get('/workspaces/:workspaceId/backlog', read, controller.backlog);
    this.router.patch('/workspaces/:workspaceId/backlog/reorder', update, controller.reorderBacklog);
    this.router.get('/workspaces/:workspaceId/sprints', read, controller.list);
    this.router.post('/workspaces/:workspaceId/sprints', write, controller.create);
    this.router.get('/workspaces/:workspaceId/sprints/:sprintId', read, controller.get);
    this.router.patch('/workspaces/:workspaceId/sprints/:sprintId', update, controller.update);
    this.router.post('/workspaces/:workspaceId/sprints/:sprintId/start', update, controller.start);
    this.router.post('/workspaces/:workspaceId/sprints/:sprintId/complete', update, controller.complete);
    this.router.post('/workspaces/:workspaceId/sprints/:sprintId/tasks', update, controller.addTasks);
    this.router.delete('/workspaces/:workspaceId/sprints/:sprintId/tasks/:taskId', update, controller.removeTask);
    this.router.patch('/workspaces/:workspaceId/sprints/:sprintId/tasks/:taskId', update, controller.updateTask);
  }
}
