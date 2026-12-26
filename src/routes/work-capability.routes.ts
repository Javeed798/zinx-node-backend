import { Router } from 'express';

import type { WorkCapabilityController } from '../controllers/work-capability.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class WorkCapabilityRoutes {
  readonly router: Router;
  readonly publicRouter: Router;

  constructor(
    controller: WorkCapabilityController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.use(requireAuth.handler);

    const read = permit.require('work.projects', AccessLevel.READ).handler;
    const write = permit.require('work.projects', AccessLevel.WRITE).handler;
    const update = permit.require('work.projects', AccessLevel.UPDATE).handler;
    const sprintRead = permit.require('work.sprints', AccessLevel.READ).handler;
    const sprintWrite = permit.require('work.sprints', AccessLevel.WRITE).handler;
    const sprintUpdate = permit.require('work.sprints', AccessLevel.UPDATE).handler;

    this.router.get('/labels', read, controller.listLabels);
    this.router.post('/labels', write, controller.createLabel);
    this.router.delete('/labels/:labelId', update, controller.deleteLabel);

    this.router.get('/projects/:projectId/tasks/:taskId/extras', read, controller.taskExtras);
    this.router.put('/projects/:projectId/tasks/:taskId/assignees', update, controller.setAssignees);
    this.router.put('/projects/:projectId/tasks/:taskId/labels', update, controller.setLabels);
    this.router.put('/projects/:projectId/tasks/:taskId/watchers', update, controller.setWatchers);
    this.router.post('/projects/:projectId/tasks/:taskId/watch', update, controller.toggleWatch);
    this.router.post('/projects/:projectId/tasks/:taskId/links', write, controller.addLink);
    this.router.delete('/projects/:projectId/tasks/:taskId/links/:linkId', update, controller.removeLink);
    this.router.patch('/projects/:projectId/tasks/:taskId/comments/:commentId', update, controller.editComment);
    this.router.delete('/projects/:projectId/tasks/:taskId/comments/:commentId', update, controller.deleteComment);
    this.router.put('/projects/:projectId/tasks/:taskId/comments/:commentId/mentions', update, controller.mentionComment);
    this.router.post('/projects/:projectId/tasks/:taskId/git-links', write, controller.addGitLink);
    this.router.delete('/projects/:projectId/tasks/:taskId/git-links/:linkId', update, controller.removeGitLink);
    this.router.patch('/projects/:projectId/tasks/:taskId/schedule', update, controller.scheduleTask);
    this.router.post('/projects/:projectId/import', write, controller.importTasks);

    this.router.get('/templates', read, controller.listTemplates);
    this.router.post('/templates', write, controller.createTemplate);
    this.router.post('/templates/:templateId/apply', write, controller.applyTemplate);
    this.router.get('/recurrences', read, controller.listRecurrences);
    this.router.post('/recurrences', write, controller.createRecurrence);

    this.router.get('/releases', sprintRead, controller.listReleases);
    this.router.post('/releases', sprintWrite, controller.createRelease);
    this.router.patch('/releases/:releaseId', sprintUpdate, controller.updateRelease);
    this.router.put('/releases/:releaseId/tasks', sprintUpdate, controller.setReleaseTasks);
    this.router.get('/sprints/:sprintId/burndown', sprintRead, controller.sprintBurndown);
    this.router.get('/velocity', sprintRead, controller.velocity);

    this.router.get('/workload', read, controller.workload);
    this.router.get('/saved-views', read, controller.listSavedViews);
    this.router.post('/saved-views', write, controller.createSavedView);
    this.router.delete('/saved-views/:viewId', update, controller.deleteSavedView);
    this.router.get('/gantt', read, controller.ganttBoard);
    this.router.get('/intake-forms', read, controller.listIntakeForms);
    this.router.post('/intake-forms', write, controller.createIntakeForm);
    this.router.get('/intake-inbox', read, controller.listIntakeInbox);
    this.router.patch('/intake-inbox/:submissionId', update, controller.triageIntake);

    this.router.get('/goals', read, controller.listGoals);
    this.router.post('/goals', write, controller.createGoal);
    this.router.patch('/goals/:goalId', update, controller.updateGoal);
    this.router.get('/portfolios', read, controller.listPortfolios);
    this.router.post('/portfolios', write, controller.createPortfolio);
    this.router.patch('/portfolios/:portfolioId', update, controller.updatePortfolio);

    this.router.get('/projects/:projectId/tasks/:taskId/timer', read, controller.currentTimer);
    this.router.post('/projects/:projectId/tasks/:taskId/timer/start', update, controller.startTimer);
    this.router.post('/projects/:projectId/tasks/:taskId/timer/stop', update, controller.stopTimer);
    this.router.get('/projects/:projectId/portal', read, controller.getPortal);
    this.router.post('/projects/:projectId/portal', write, controller.enablePortal);
    this.router.post('/deal-onboarding', write, controller.createDealOnboarding);
    this.router.get('/git-hook', read, controller.getGitHook);
    this.router.post('/git-hook', write, controller.enableGitHook);
    this.router.post('/whiteboards/:whiteboardId/sticky-tasks', write, controller.createStickyTasks);

    this.publicRouter = Router();
    this.publicRouter.get('/intake/:token', controller.publicIntakeForm);
    this.publicRouter.post('/intake/:token', controller.submitIntake);
    this.publicRouter.get('/portal/:token', controller.publicPortal);
    this.publicRouter.post('/git/:token', controller.gitWebhook);
    this.publicRouter.get('/:token', controller.publicIntakeForm);
    this.publicRouter.post('/:token', controller.submitIntake);
  }
}
