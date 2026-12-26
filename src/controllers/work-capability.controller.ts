import type { Request, Response } from 'express';

import {
  applyTemplateSchema,
  commentEditSchema,
  dealOnboardingSchema,
  gitLinkSchema,
  goalBodySchema,
  idListSchema,
  importTasksSchema,
  intakeFormSchema,
  intakeSubmitSchema,
  intakeTriageSchema,
  labelBodySchema,
  linkBodySchema,
  mentionCommentSchema,
  portfolioBodySchema,
  recurrenceBodySchema,
  releaseBodySchema,
  releaseTasksSchema,
  savedViewSchema,
  scheduleBodySchema,
  stickyTasksSchema,
  templateBodySchema,
} from '../dtos/work-capability.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { WorkCapabilityService } from '../services/work-capability.service.js';
import type { WorkPlanningService } from '../services/work-planning.service.js';
import { BaseController } from './base.controller.js';

export class WorkCapabilityController extends BaseController {
  constructor(
    private readonly work: WorkCapabilityService,
    private readonly planning: WorkPlanningService,
  ) {
    super();
  }

  listLabels = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.listLabels(actorOf(req), workspaceOf(req)));
  };

  createLabel = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.createLabel(actorOf(req), workspaceOf(req), parse(labelBodySchema, req.body)));
  };

  deleteLabel = async (req: Request, res: Response): Promise<void> => {
    await this.work.deleteLabel(actorOf(req), workspaceOf(req), parseUuidParam(req.params.labelId, 'labelId'));
    this.noContent(res);
  };

  taskExtras = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(res, await this.work.getTaskExtras(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId));
  };

  setAssignees = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const body = parse(idListSchema, req.body);
    this.ok(res, await this.work.setAssignees(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, body.userIds ?? []));
  };

  setLabels = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const body = parse(idListSchema, req.body);
    this.ok(res, await this.work.setLabels(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, body.labelIds ?? []));
  };

  setWatchers = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const body = parse(idListSchema, req.body);
    this.ok(res, await this.work.setWatchers(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, body.userIds ?? []));
  };

  toggleWatch = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(res, await this.work.toggleWatch(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId));
  };

  addLink = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.created(
      res,
      await this.work.addLink(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, parse(linkBodySchema, req.body)),
    );
  };

  removeLink = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    await this.work.removeLink(
      actorOf(req),
      ids.workspaceId,
      ids.projectId,
      ids.taskId,
      parseUuidParam(req.params.linkId, 'linkId'),
    );
    this.noContent(res);
  };

  editComment = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const body = parse(commentEditSchema, req.body);
    this.ok(
      res,
      await this.work.editComment(
        actorOf(req),
        ids.workspaceId,
        ids.projectId,
        ids.taskId,
        parseUuidParam(req.params.commentId, 'commentId'),
        body.body,
      ),
    );
  };

  deleteComment = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    await this.work.deleteComment(
      actorOf(req),
      ids.workspaceId,
      ids.projectId,
      ids.taskId,
      parseUuidParam(req.params.commentId, 'commentId'),
    );
    this.noContent(res);
  };

  mentionComment = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const body = parse(mentionCommentSchema, req.body);
    this.ok(
      res,
      await this.work.saveCommentMentions(
        actorOf(req),
        ids.workspaceId,
        ids.projectId,
        ids.taskId,
        parseUuidParam(req.params.commentId, 'commentId'),
        body.mentionUserIds ?? [],
      ),
    );
  };

  addGitLink = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.created(
      res,
      await this.work.addGitLink(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, parse(gitLinkSchema, req.body)),
    );
  };

  removeGitLink = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    await this.work.removeGitLink(
      actorOf(req),
      ids.workspaceId,
      ids.projectId,
      ids.taskId,
      parseUuidParam(req.params.linkId, 'linkId'),
    );
    this.noContent(res);
  };

  scheduleTask = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(
      res,
      await this.work.scheduleTask(
        actorOf(req),
        ids.workspaceId,
        ids.projectId,
        ids.taskId,
        parse(scheduleBodySchema, req.body),
      ),
    );
  };

  listTemplates = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.listTemplates(actorOf(req), workspaceOf(req)));
  };

  createTemplate = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.createTemplate(actorOf(req), workspaceOf(req), parse(templateBodySchema, req.body)));
  };

  applyTemplate = async (req: Request, res: Response): Promise<void> => {
    const body = parse(applyTemplateSchema, req.body);
    this.created(
      res,
      await this.work.applyTemplate(actorOf(req), workspaceOf(req), parseUuidParam(req.params.templateId, 'templateId'), body.projectId),
    );
  };

  listRecurrences = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.listRecurrences(actorOf(req), workspaceOf(req)));
  };

  createRecurrence = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.work.createRecurrence(actorOf(req), workspaceOf(req), parse(recurrenceBodySchema, req.body)),
    );
  };

  listReleases = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    this.ok(res, await this.work.listReleases(actorOf(req), workspaceOf(req), projectId));
  };

  createRelease = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.createRelease(actorOf(req), workspaceOf(req), parse(releaseBodySchema, req.body)));
  };

  updateRelease = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.work.updateRelease(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.releaseId, 'releaseId'),
        parse(releaseBodySchema.partial(), req.body),
      ),
    );
  };

  setReleaseTasks = async (req: Request, res: Response): Promise<void> => {
    const body = parse(releaseTasksSchema, req.body);
    this.ok(
      res,
      await this.work.setReleaseTasks(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.releaseId, 'releaseId'),
        body.taskIds,
      ),
    );
  };

  sprintBurndown = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.work.sprintBurndown(actorOf(req), workspaceOf(req), parseUuidParam(req.params.sprintId, 'sprintId')),
    );
  };

  velocity = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    this.ok(res, await this.work.velocity(actorOf(req), workspaceOf(req), projectId));
  };

  workload = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.workload(actorOf(req), workspaceOf(req)));
  };

  listSavedViews = async (req: Request, res: Response): Promise<void> => {
    const surface = typeof req.query.surface === 'string' ? req.query.surface : undefined;
    this.ok(res, await this.work.listSavedViews(actorOf(req), workspaceOf(req), surface));
  };

  createSavedView = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.createSavedView(actorOf(req), workspaceOf(req), parse(savedViewSchema, req.body)));
  };

  deleteSavedView = async (req: Request, res: Response): Promise<void> => {
    await this.work.deleteSavedView(actorOf(req), workspaceOf(req), parseUuidParam(req.params.viewId, 'viewId'));
    this.noContent(res);
  };

  ganttBoard = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    this.ok(res, await this.work.ganttBoard(actorOf(req), workspaceOf(req), projectId));
  };

  listIntakeInbox = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.listIntakeInbox(actorOf(req), workspaceOf(req)));
  };

  triageIntake = async (req: Request, res: Response): Promise<void> => {
    const body = parse(intakeTriageSchema, req.body);
    this.ok(
      res,
      await this.work.triageIntake(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.submissionId, 'submissionId'),
        body.status,
      ),
    );
  };

  listGoals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.planning.listGoals(actorOf(req), workspaceOf(req)));
  };

  createGoal = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.planning.createGoal(actorOf(req), workspaceOf(req), parse(goalBodySchema, req.body)));
  };

  updateGoal = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.planning.updateGoal(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.goalId, 'goalId'),
        parse(goalBodySchema.partial(), req.body),
      ),
    );
  };

  listPortfolios = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.planning.listPortfolios(actorOf(req), workspaceOf(req)));
  };

  createPortfolio = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.planning.createPortfolio(actorOf(req), workspaceOf(req), parse(portfolioBodySchema, req.body)),
    );
  };

  updatePortfolio = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.planning.updatePortfolio(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.portfolioId, 'portfolioId'),
        parse(portfolioBodySchema.partial(), req.body),
      ),
    );
  };

  currentTimer = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(res, await this.planning.currentTimer(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId));
  };

  startTimer = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(res, await this.planning.startTimer(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId));
  };

  stopTimer = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(res, await this.planning.stopTimer(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId));
  };

  getPortal = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.planning.getPortal(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId')),
    );
  };

  enablePortal = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.planning.enablePortal(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId')),
    );
  };

  publicPortal = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.planning.publicPortal(String(req.params.token ?? '')));
  };

  createDealOnboarding = async (req: Request, res: Response): Promise<void> => {
    const body = parse(dealOnboardingSchema, req.body);
    this.created(res, await this.planning.createDealOnboarding(actorOf(req), workspaceOf(req), body.dealId));
  };

  listIntakeForms = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.listIntakeForms(actorOf(req), workspaceOf(req)));
  };

  createIntakeForm = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.createIntakeForm(actorOf(req), workspaceOf(req), parse(intakeFormSchema, req.body)));
  };

  publicIntakeForm = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.publicIntakeForm(String(req.params.token ?? '')));
  };

  submitIntake = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.work.submitIntake(String(req.params.token ?? ''), parse(intakeSubmitSchema, req.body)));
  };

  getGitHook = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.getGitHook(actorOf(req), workspaceOf(req)));
  };

  enableGitHook = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.enableGitHook(actorOf(req), workspaceOf(req)));
  };

  gitWebhook = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.work.handleGitWebhook(String(req.params.token ?? ''), req.headers, req.body));
  };

  createStickyTasks = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.work.createStickyTasks(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.whiteboardId, 'whiteboardId'),
        parse(stickyTasksSchema, req.body),
      ),
    );
  };

  importTasks = async (req: Request, res: Response): Promise<void> => {
    const body = parse(importTasksSchema, req.body);
    this.created(
      res,
      await this.work.importTasks(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        body.rows,
      ),
    );
  };
}

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: import('zod').ZodError } }, value: unknown): T {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

function workspaceOf(req: Request): string {
  return parseUuidParam(req.params.workspaceId, 'workspaceId');
}

function taskIds(req: Request) {
  return {
    workspaceId: workspaceOf(req),
    projectId: parseUuidParam(req.params.projectId, 'projectId'),
    taskId: parseUuidParam(req.params.taskId, 'taskId'),
  };
}
