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

    this.router.get('/raid', read, controller.listRaid);
    this.router.post('/raid', write, controller.createRaid);
    this.router.patch('/raid/:raidId', update, controller.updateRaid);
    this.router.delete('/raid/:raidId', update, controller.deleteRaid);
    this.router.get('/updates', read, controller.listUpdates);
    this.router.post('/projects/:projectId/updates', write, controller.createUpdate);
    this.router.get('/rules', read, controller.getRules);
    this.router.patch('/rules', update, controller.updateRules);
    this.router.get('/alerts', read, controller.listAlerts);
    this.router.get('/command', read, controller.commandCenter);
    this.router.get('/staffing', read, controller.staffing);
    this.router.get('/projects/:projectId/tasks/:taskId/promise', read, controller.promiseCheck);
    this.router.get('/projects/:projectId/guests', read, controller.listGuests);
    this.router.post('/projects/:projectId/guests', write, controller.inviteGuest);
    this.router.post('/projects/:projectId/guests/:inviteId/revoke', update, controller.revokeGuest);

    this.router.get('/schedule', read, controller.listSchedule);
    this.router.post('/projects/:projectId/baselines', write, controller.captureBaseline);
    this.router.patch('/projects/:projectId/tasks/:taskId/milestone', update, controller.setMilestone);
    this.router.post('/raid/:raidId/convert', write, controller.convertRaid);
    this.router.get('/changes', read, controller.listChanges);
    this.router.post('/changes', write, controller.createChange);
    this.router.patch('/changes/:changeId', update, controller.decideChange);
    this.router.post('/changes/:changeId/apply', update, controller.applyChange);
    this.router.get('/projects/:projectId/charter', read, controller.getCharter);
    this.router.put('/projects/:projectId/charter', update, controller.saveCharter);
    this.router.get('/raci', read, controller.listRaci);
    this.router.post('/raci', write, controller.upsertRaci);
    this.router.delete('/raci/:raciId', update, controller.deleteRaci);
    this.router.get('/stakeholders', read, controller.listStakeholders);
    this.router.post('/stakeholders', write, controller.createStakeholder);
    this.router.delete('/stakeholders/:stakeholderId', update, controller.deleteStakeholder);
    this.router.get('/meetings', read, controller.listMeetings);
    this.router.post('/meetings', write, controller.createMeeting);
    this.router.post('/meetings/:meetingId/actions', write, controller.addMeetingAction);
    this.router.post('/meetings/:meetingId/actions/:actionId/convert', write, controller.convertMeetingAction);
    this.router.get('/lessons', read, controller.listLessons);
    this.router.post('/lessons', write, controller.createLesson);
    this.router.get('/gates', read, controller.listGates);
    this.router.post('/gates', write, controller.createGate);
    this.router.patch('/gates/:gateId', update, controller.decideGate);

    this.router.get('/my', read, controller.myWork);
    this.router.get('/approvals', read, controller.approvals);
    this.router.get('/risks', read, controller.riskMatrix);
    this.router.get('/benefits', read, controller.listBenefits);
    this.router.post('/benefits', write, controller.createBenefit);
    this.router.patch('/benefits/:benefitId', update, controller.updateBenefit);
    this.router.delete('/benefits/:benefitId', update, controller.deleteBenefit);
    this.router.get('/projects/:projectId/closeout', read, controller.getCloseout);
    this.router.put('/projects/:projectId/closeout', update, controller.saveCloseout);
    this.router.post('/watchlist', update, controller.toggleWatchlist);
    this.router.get('/scores', read, controller.listScores);
    this.router.put('/scores', update, controller.saveScore);
    this.router.get('/deps', read, controller.listDeps);
    this.router.post('/deps', write, controller.createDep);
    this.router.patch('/deps/:depId', update, controller.clearDep);
    this.router.get('/holidays', read, controller.listHolidays);
    this.router.post('/holidays', write, controller.createHoliday);
    this.router.delete('/holidays/:holidayId', update, controller.deleteHoliday);
    this.router.get('/digest', read, controller.digest);

    this.router.get('/people', read, controller.people);
    this.router.get('/lookahead', read, controller.lookahead);
    this.router.get('/flow', read, controller.flow);
    this.router.get('/aging', read, controller.aging);
    this.router.get('/sla', read, controller.getSla);
    this.router.put('/sla', update, controller.saveSla);
    this.router.get('/freezes', read, controller.listFreezes);
    this.router.post('/freezes', write, controller.createFreeze);
    this.router.delete('/freezes/:freezeId', update, controller.deleteFreeze);
    this.router.get('/escalations', read, controller.listEscalations);
    this.router.post('/escalations', write, controller.createEscalation);
    this.router.patch('/escalations/:escalationId', update, controller.updateEscalation);
    this.router.get('/projects/:projectId/cutover', read, controller.getCutover);
    this.router.put('/projects/:projectId/cutover', update, controller.saveCutover);
    this.router.post('/projects/:projectId/cutover/steps', write, controller.addCutoverStep);
    this.router.patch('/cutover-steps/:stepId', update, controller.updateCutoverStep);
    this.router.get('/company-links', read, controller.listCompanyLinks);
    this.router.get('/company-catalog', read, controller.companyCatalog);
    this.router.post('/company-links', write, controller.createCompanyLink);
    this.router.delete('/company-links/:linkId', update, controller.deleteCompanyLink);
    this.router.get('/resource-requests', read, controller.listResourceRequests);
    this.router.post('/resource-requests', write, controller.createResourceRequest);
    this.router.patch('/resource-requests/:requestId', update, controller.decideResourceRequest);
    this.router.get('/quality', read, controller.listQuality);
    this.router.post('/quality', write, controller.createQuality);
    this.router.patch('/quality/:itemId', update, controller.updateQuality);

    this.publicRouter = Router();
    this.publicRouter.get('/intake/:token', controller.publicIntakeForm);
    this.publicRouter.post('/intake/:token', controller.submitIntake);
    this.publicRouter.get('/portal/:token', controller.publicPortal);
    this.publicRouter.post('/git/:token', controller.gitWebhook);
    this.publicRouter.get('/guest/:token', controller.publicGuest);
    this.publicRouter.post('/guest/:token', controller.acceptGuest);
    this.publicRouter.get('/:token', controller.publicIntakeForm);
    this.publicRouter.post('/:token', controller.submitIntake);
  }
}
