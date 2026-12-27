import type { Request, Response } from 'express';
import type { ZodType } from 'zod';

import {
  addStakeholderBodySchema,
  createGoalBodySchema,
  leaderboardQuerySchema,
  updateStakeholderBodySchema,
  createSequenceBodySchema,
  enrollmentActionBodySchema,
  enrollmentListQuerySchema,
  enrollSequenceBodySchema,
  forecastQuerySchema,
  goalListQuerySchema,
  salesScopeQuerySchema,
  updateGoalBodySchema,
  updateSequenceBodySchema,
} from '../dtos/crm-sales.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import { assistantAskBody, assistantSummaryBody, type CrmAssistantService } from '../services/crm-assistant.service.js';
import type { CrmSalesService } from '../services/crm-sales.service.js';
import { BaseController } from './base.controller.js';

function parse<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

export class CrmSalesController extends BaseController {
  constructor(
    private readonly sales: CrmSalesService,
    private readonly assistant: CrmAssistantService,
  ) {
    super();
  }

  assistantDesk = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.assistant.desk(actorOf(req), this.workspace(req)));
  };

  assistantAsk = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.assistant.ask(actorOf(req), this.workspace(req), parse(assistantAskBody, req.body)));
  };

  assistantSummary = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.assistant.summarize(actorOf(req), this.workspace(req), parse(assistantSummaryBody, req.body)));
  };

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  hub = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.hub(actorOf(req), this.workspace(req), parse(salesScopeQuerySchema, req.query)));
  };

  worklist = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.worklist(actorOf(req), this.workspace(req), parse(salesScopeQuerySchema, req.query)));
  };

  forecast = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.forecast(actorOf(req), this.workspace(req), parse(forecastQuerySchema, req.query)));
  };

  dealInsights = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.dealInsights(actorOf(req), this.workspace(req), parseUuidParam(req.params.dealId, 'dealId')),
    );
  };

  leadInsights = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.leadInsights(actorOf(req), this.workspace(req), parseUuidParam(req.params.leadId, 'leadId')),
    );
  };

  rescoreLeads = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.rescoreLeads(actorOf(req), this.workspace(req)));
  };

  listSequences = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.listSequences(actorOf(req), this.workspace(req)));
  };

  getSequence = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.getSequence(actorOf(req), this.workspace(req), parseUuidParam(req.params.sequenceId, 'sequenceId')),
    );
  };

  createSequence = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.sales.createSequence(actorOf(req), this.workspace(req), parse(createSequenceBodySchema, req.body)),
    );
  };

  updateSequence = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.updateSequence(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sequenceId, 'sequenceId'),
        parse(updateSequenceBodySchema, req.body),
      ),
    );
  };

  deleteSequence = async (req: Request, res: Response): Promise<void> => {
    await this.sales.deleteSequence(actorOf(req), this.workspace(req), parseUuidParam(req.params.sequenceId, 'sequenceId'));
    this.noContent(res);
  };

  enroll = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.enroll(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sequenceId, 'sequenceId'),
        parse(enrollSequenceBodySchema, req.body),
      ),
    );
  };

  listEnrollments = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.listEnrollments(actorOf(req), this.workspace(req), parse(enrollmentListQuerySchema, req.query)),
    );
  };

  actOnEnrollment = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.actOnEnrollment(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.enrollmentId, 'enrollmentId'),
        parse(enrollmentActionBodySchema, req.body),
      ),
    );
  };

  listGoals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.listGoals(actorOf(req), this.workspace(req), parse(goalListQuerySchema, req.query)));
  };

  createGoal = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.sales.createGoal(actorOf(req), this.workspace(req), parse(createGoalBodySchema, req.body)));
  };

  updateGoal = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.updateGoal(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.goalId, 'goalId'),
        parse(updateGoalBodySchema, req.body),
      ),
    );
  };

  deleteGoal = async (req: Request, res: Response): Promise<void> => {
    await this.sales.deleteGoal(actorOf(req), this.workspace(req), parseUuidParam(req.params.goalId, 'goalId'));
    this.noContent(res);
  };

  leaderboard = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sales.leaderboard(actorOf(req), this.workspace(req), parse(leaderboardQuerySchema, req.query)));
  };

  listStakeholders = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sales.listStakeholders(actorOf(req), this.workspace(req), parseUuidParam(req.params.dealId, 'dealId')),
    );
  };

  addStakeholder = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.sales.addStakeholder(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.dealId, 'dealId'),
        parse(addStakeholderBodySchema, req.body),
      ),
    );
  };

  updateStakeholder = async (req: Request, res: Response): Promise<void> => {
    await this.sales.updateStakeholder(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.stakeholderId, 'stakeholderId'),
      parse(updateStakeholderBodySchema, req.body),
    );
    this.noContent(res);
  };

  removeStakeholder = async (req: Request, res: Response): Promise<void> => {
    await this.sales.removeStakeholder(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.stakeholderId, 'stakeholderId'),
    );
    this.noContent(res);
  };
}
