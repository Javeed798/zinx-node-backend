import type { Request, Response } from 'express';

import {
  applyTemplateSchema,
  baselineBodySchema,
  benefitBodySchema,
  benefitPatchSchema,
  changeBodySchema,
  changeDecideSchema,
  charterBodySchema,
  closeoutBodySchema,
  commentEditSchema,
  dealOnboardingSchema,
  gateBodySchema,
  gateDecideSchema,
  gitLinkSchema,
  goalBodySchema,
  guestAcceptSchema,
  holidayBodySchema,
  guestInviteSchema,
  idListSchema,
  importTasksSchema,
  intakeFormSchema,
  intakeSubmitSchema,
  intakeTriageSchema,
  labelBodySchema,
  lessonBodySchema,
  linkBodySchema,
  meetingActionSchema,
  meetingBodySchema,
  mentionCommentSchema,
  milestoneBodySchema,
  portfolioBodySchema,
  raciBodySchema,
  raidBodySchema,
  recurrenceBodySchema,
  scoreBodySchema,
  releaseBodySchema,
  releaseTasksSchema,
  savedViewSchema,
  scheduleBodySchema,
  stakeholderBodySchema,
  statusUpdateSchema,
  stickyTasksSchema,
  templateBodySchema,
  workRulesSchema,
  watchlistBodySchema,
  crossDepBodySchema,
  slaBodySchema,
  freezeBodySchema,
  escalationBodySchema,
  escalationPatchSchema,
  cutoverBodySchema,
  cutoverStepBodySchema,
  cutoverStepPatchSchema,
  companyLinkBodySchema,
  resourceRequestBodySchema,
  resourceDecideSchema,
  qualityBodySchema,
  qualityPatchSchema,
} from '../dtos/work-capability.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { listQuery } from '../services/work-page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { WorkCapabilityService } from '../services/work-capability.service.js';
import type { WorkPlanningService } from '../services/work-planning.service.js';
import type { WorkPmoControlService } from '../services/work-pmo-control.service.js';
import type { WorkPmoDeliveryService } from '../services/work-pmo-delivery.service.js';
import type { WorkPmoOperateService } from '../services/work-pmo-operate.service.js';
import type { WorkPmoService } from '../services/work-pmo.service.js';
import { BaseController } from './base.controller.js';

export class WorkCapabilityController extends BaseController {
  constructor(
    private readonly work: WorkCapabilityService,
    private readonly planning: WorkPlanningService,
    private readonly pmo: WorkPmoService,
    private readonly control: WorkPmoControlService,
    private readonly operate: WorkPmoOperateService,
    private readonly delivery: WorkPmoDeliveryService,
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
    this.ok(res, await this.work.listTemplates(actorOf(req), workspaceOf(req), listQuery(req.query)));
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
    this.ok(res, await this.work.listRecurrences(actorOf(req), workspaceOf(req), listQuery(req.query)));
  };

  createRecurrence = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.work.createRecurrence(actorOf(req), workspaceOf(req), parse(recurrenceBodySchema, req.body)),
    );
  };

  listReleases = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    this.ok(res, await this.work.listReleases(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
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
    this.ok(res, await this.work.workload(actorOf(req), workspaceOf(req), listQuery(req.query)));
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
    this.ok(res, await this.work.listIntakeInbox(actorOf(req), workspaceOf(req), listQuery(req.query)));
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
    this.ok(res, await this.planning.listGoals(actorOf(req), workspaceOf(req), listQuery(req.query)));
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
    this.ok(res, await this.planning.listPortfolios(actorOf(req), workspaceOf(req), listQuery(req.query)));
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
    this.ok(res, await this.work.listIntakeForms(actorOf(req), workspaceOf(req), listQuery(req.query)));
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

  listRaid = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.pmo.listRaid(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createRaid = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.pmo.createRaid(actorOf(req), workspaceOf(req), parse(raidBodySchema, req.body)));
  };

  updateRaid = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.pmo.updateRaid(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.raidId, 'raidId'),
        parse(raidBodySchema.partial(), req.body),
      ),
    );
  };

  deleteRaid = async (req: Request, res: Response): Promise<void> => {
    await this.pmo.deleteRaid(actorOf(req), workspaceOf(req), parseUuidParam(req.params.raidId, 'raidId'));
    this.noContent(res);
  };

  listUpdates = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.pmo.listUpdates(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createUpdate = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.pmo.createUpdate(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(statusUpdateSchema, req.body),
      ),
    );
  };

  getRules = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.getRules(actorOf(req), workspaceOf(req)));
  };

  updateRules = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.updateRules(actorOf(req), workspaceOf(req), parse(workRulesSchema, req.body)));
  };

  listAlerts = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.listAlerts(actorOf(req), workspaceOf(req)));
  };

  commandCenter = async (req: Request, res: Response): Promise<void> => {
    const actor = actorOf(req);
    const workspaceId = workspaceOf(req);
    const [base, extra] = await Promise.all([
      this.pmo.commandCenter(actor, workspaceId),
      this.control.commandExtras(actor, workspaceId),
    ]);
    this.ok(res, { ...base, ...extra });
  };

  promiseCheck = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    const dueOn = typeof req.query.dueOn === 'string' ? req.query.dueOn : undefined;
    this.ok(res, await this.pmo.promiseCheck(actorOf(req), ids.workspaceId, ids.projectId, ids.taskId, dueOn));
  };

  listGuests = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.pmo.listGuests(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId'), listQuery(req.query)),
    );
  };

  inviteGuest = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.pmo.inviteGuest(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(guestInviteSchema, req.body),
      ),
    );
  };

  revokeGuest = async (req: Request, res: Response): Promise<void> => {
    await this.pmo.revokeGuest(
      actorOf(req),
      workspaceOf(req),
      parseUuidParam(req.params.projectId, 'projectId'),
      parseUuidParam(req.params.inviteId, 'inviteId'),
    );
    this.noContent(res);
  };

  staffing = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.staffingForDeal(actorOf(req), workspaceOf(req)));
  };

  publicGuest = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.publicGuest(String(req.params.token ?? '')));
  };

  acceptGuest = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.pmo.acceptGuest(String(req.params.token ?? ''), parse(guestAcceptSchema, req.body)));
  };

  listSchedule = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listSchedule(actorOf(req), workspaceOf(req), projectId));
  };

  captureBaseline = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.control.captureBaseline(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(baselineBodySchema, req.body).name,
      ),
    );
  };

  setMilestone = async (req: Request, res: Response): Promise<void> => {
    const ids = taskIds(req);
    this.ok(
      res,
      await this.control.setMilestone(
        actorOf(req),
        ids.workspaceId,
        ids.projectId,
        ids.taskId,
        parse(milestoneBodySchema, req.body).milestone,
      ),
    );
  };

  convertRaid = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.control.convertRaid(actorOf(req), workspaceOf(req), parseUuidParam(req.params.raidId, 'raidId')),
    );
  };

  listChanges = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listChanges(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createChange = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.control.createChange(actorOf(req), workspaceOf(req), parse(changeBodySchema, req.body)));
  };

  decideChange = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.control.decideChange(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.changeId, 'changeId'),
        parse(changeDecideSchema, req.body),
      ),
    );
  };

  applyChange = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.control.applyChange(actorOf(req), workspaceOf(req), parseUuidParam(req.params.changeId, 'changeId')),
    );
  };

  getCharter = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.control.getCharter(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId')),
    );
  };

  saveCharter = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.control.saveCharter(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(charterBodySchema, req.body),
      ),
    );
  };

  listRaci = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listRaci(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  upsertRaci = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.control.upsertRaci(actorOf(req), workspaceOf(req), parse(raciBodySchema, req.body)));
  };

  deleteRaci = async (req: Request, res: Response): Promise<void> => {
    await this.control.deleteRaci(actorOf(req), workspaceOf(req), parseUuidParam(req.params.raciId, 'raciId'));
    this.noContent(res);
  };

  listStakeholders = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listStakeholders(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createStakeholder = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.control.createStakeholder(actorOf(req), workspaceOf(req), parse(stakeholderBodySchema, req.body)),
    );
  };

  deleteStakeholder = async (req: Request, res: Response): Promise<void> => {
    await this.control.deleteStakeholder(
      actorOf(req),
      workspaceOf(req),
      parseUuidParam(req.params.stakeholderId, 'stakeholderId'),
    );
    this.noContent(res);
  };

  listMeetings = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listMeetings(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createMeeting = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.control.createMeeting(actorOf(req), workspaceOf(req), parse(meetingBodySchema, req.body)));
  };

  addMeetingAction = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.control.addMeetingAction(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.meetingId, 'meetingId'),
        parse(meetingActionSchema, req.body),
      ),
    );
  };

  convertMeetingAction = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.control.convertMeetingAction(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.meetingId, 'meetingId'),
        parseUuidParam(req.params.actionId, 'actionId'),
      ),
    );
  };

  listLessons = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listLessons(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createLesson = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.control.createLesson(actorOf(req), workspaceOf(req), parse(lessonBodySchema, req.body)));
  };

  listGates = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.control.listGates(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createGate = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.control.createGate(actorOf(req), workspaceOf(req), parse(gateBodySchema, req.body)));
  };

  decideGate = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.control.decideGate(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.gateId, 'gateId'),
        parse(gateDecideSchema, req.body),
      ),
    );
  };

  myWork = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.myWork(actorOf(req), workspaceOf(req)));
  };

  approvals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.approvals(actorOf(req), workspaceOf(req), listQuery(req.query)));
  };

  riskMatrix = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.operate.riskMatrix(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  listBenefits = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.operate.listBenefits(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createBenefit = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.operate.createBenefit(actorOf(req), workspaceOf(req), parse(benefitBodySchema, req.body)));
  };

  updateBenefit = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.operate.updateBenefit(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.benefitId, 'benefitId'),
        parse(benefitPatchSchema, req.body),
      ),
    );
  };

  deleteBenefit = async (req: Request, res: Response): Promise<void> => {
    await this.operate.deleteBenefit(actorOf(req), workspaceOf(req), parseUuidParam(req.params.benefitId, 'benefitId'));
    this.noContent(res);
  };

  getCloseout = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.operate.getCloseout(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId')),
    );
  };

  saveCloseout = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.operate.saveCloseout(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(closeoutBodySchema, req.body),
      ),
    );
  };

  toggleWatchlist = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.toggleWatch(actorOf(req), workspaceOf(req), parse(watchlistBodySchema, req.body)));
  };

  listScores = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.operate.listScores(actorOf(req), workspaceOf(req), projectId));
  };

  saveScore = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.saveScore(actorOf(req), workspaceOf(req), parse(scoreBodySchema, req.body)));
  };

  listDeps = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.listDeps(actorOf(req), workspaceOf(req)));
  };

  createDep = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.operate.createDep(actorOf(req), workspaceOf(req), parse(crossDepBodySchema, req.body)));
  };

  clearDep = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.clearDep(actorOf(req), workspaceOf(req), parseUuidParam(req.params.depId, 'depId')));
  };

  listHolidays = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.listHolidays(actorOf(req), workspaceOf(req)));
  };

  createHoliday = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.operate.createHoliday(actorOf(req), workspaceOf(req), parse(holidayBodySchema, req.body)));
  };

  deleteHoliday = async (req: Request, res: Response): Promise<void> => {
    await this.operate.deleteHoliday(actorOf(req), workspaceOf(req), parseUuidParam(req.params.holidayId, 'holidayId'));
    this.noContent(res);
  };

  digest = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.operate.digest(actorOf(req), workspaceOf(req)));
  };

  people = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.delivery.people(actorOf(req), workspaceOf(req)));
  };

  lookahead = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    const days = typeof req.query.days === 'string' ? Number(req.query.days) : 21;
    this.ok(res, await this.delivery.lookahead(actorOf(req), workspaceOf(req), projectId, Number.isFinite(days) ? days : 21, listQuery(req.query)));
  };

  flow = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.flow(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  aging = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.aging(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  getSla = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.delivery.getSla(actorOf(req), workspaceOf(req)));
  };

  saveSla = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.delivery.saveSla(actorOf(req), workspaceOf(req), parse(slaBodySchema, req.body)));
  };

  listFreezes = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.listFreezes(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createFreeze = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.delivery.createFreeze(actorOf(req), workspaceOf(req), parse(freezeBodySchema, req.body)));
  };

  deleteFreeze = async (req: Request, res: Response): Promise<void> => {
    await this.delivery.deleteFreeze(actorOf(req), workspaceOf(req), parseUuidParam(req.params.freezeId, 'freezeId'));
    this.noContent(res);
  };

  listEscalations = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.listEscalations(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createEscalation = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.delivery.createEscalation(actorOf(req), workspaceOf(req), parse(escalationBodySchema, req.body)),
    );
  };

  updateEscalation = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.updateEscalation(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.escalationId, 'escalationId'),
        parse(escalationPatchSchema, req.body),
      ),
    );
  };

  getCutover = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.getCutover(actorOf(req), workspaceOf(req), parseUuidParam(req.params.projectId, 'projectId'), listQuery(req.query)),
    );
  };

  saveCutover = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.saveCutover(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(cutoverBodySchema, req.body),
      ),
    );
  };

  addCutoverStep = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.delivery.addCutoverStep(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.projectId, 'projectId'),
        parse(cutoverStepBodySchema, req.body),
      ),
    );
  };

  updateCutoverStep = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.updateCutoverStep(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.stepId, 'stepId'),
        parse(cutoverStepPatchSchema, req.body),
      ),
    );
  };

  listCompanyLinks = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.listCompanyLinks(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  companyCatalog = async (req: Request, res: Response): Promise<void> => {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : '';
    if (kind !== 'deal' && kind !== 'invoice' && kind !== 'ticket' && kind !== 'leave') {
      throw new ValidationError({ kind: 'Choose deal, invoice, ticket, or leave' });
    }
    this.ok(res, await this.delivery.companyCatalog(actorOf(req), workspaceOf(req), kind));
  };

  createCompanyLink = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.delivery.createCompanyLink(actorOf(req), workspaceOf(req), parse(companyLinkBodySchema, req.body)),
    );
  };

  deleteCompanyLink = async (req: Request, res: Response): Promise<void> => {
    await this.delivery.deleteCompanyLink(actorOf(req), workspaceOf(req), parseUuidParam(req.params.linkId, 'linkId'));
    this.noContent(res);
  };

  listResourceRequests = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.listResourceRequests(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createResourceRequest = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.delivery.createResourceRequest(actorOf(req), workspaceOf(req), parse(resourceRequestBodySchema, req.body)),
    );
  };

  decideResourceRequest = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.decideResourceRequest(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.requestId, 'requestId'),
        parse(resourceDecideSchema, req.body).status,
      ),
    );
  };

  listQuality = async (req: Request, res: Response): Promise<void> => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    this.ok(res, await this.delivery.listQuality(actorOf(req), workspaceOf(req), projectId, listQuery(req.query)));
  };

  createQuality = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.delivery.createQuality(actorOf(req), workspaceOf(req), parse(qualityBodySchema, req.body)));
  };

  updateQuality = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.delivery.updateQuality(
        actorOf(req),
        workspaceOf(req),
        parseUuidParam(req.params.itemId, 'itemId'),
        parse(qualityPatchSchema, req.body),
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
