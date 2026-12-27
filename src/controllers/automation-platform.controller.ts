import type { Request, Response } from 'express';

import {
  bulkExecutionBodySchema,
  createVariableBodySchema,
  executionSearchQuerySchema,
  importWorkflowBodySchema,
  kvSetBodySchema,
  pruneExecutionsBodySchema,
  updateVariableBodySchema,
} from '../dtos/automation.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { AutomationPlatformService } from '../services/automation-platform.service.js';
import { BaseController } from './base.controller.js';

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function queryNumber(value: unknown): number | undefined {
  const n = Number(value);
  return typeof value === 'string' && Number.isFinite(n) ? n : undefined;
}

export class AutomationPlatformController extends BaseController {
  constructor(private readonly platform: AutomationPlatformService) {
    super();
  }

  private workspace(req: Request) {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  listVariables = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.platform.listVariables(actorOf(req), this.workspace(req), req.query));
  };

  createVariable = async (req: Request, res: Response): Promise<void> => {
    const parsed = createVariableBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.platform.createVariable(actorOf(req), this.workspace(req), parsed.data));
  };

  updateVariable = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateVariableBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.platform.updateVariable(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.variableId, 'variableId'),
        parsed.data,
      ),
    );
  };

  deleteVariable = async (req: Request, res: Response): Promise<void> => {
    await this.platform.deleteVariable(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.variableId, 'variableId'),
    );
    this.noContent(res);
  };

  listStorage = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.platform.listStorage(actorOf(req), this.workspace(req), {
        namespace: queryString(req.query.namespace),
        q: queryString(req.query.q),
        page: queryNumber(req.query.page),
        pageSize: queryNumber(req.query.pageSize),
      }),
    );
  };

  setStorage = async (req: Request, res: Response): Promise<void> => {
    const parsed = kvSetBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.platform.setStorage(actorOf(req), this.workspace(req), parsed.data));
  };

  deleteStorage = async (req: Request, res: Response): Promise<void> => {
    const namespace = queryString(req.query.namespace);
    if (!namespace) throw new ValidationError({ namespace: 'required' });
    this.ok(
      res,
      await this.platform.deleteStorage(actorOf(req), this.workspace(req), namespace, queryString(req.query.key) ?? null),
    );
  };

  listAudit = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.platform.listAudit(actorOf(req), this.workspace(req), {
        entityType: queryString(req.query.entityType),
        entityId: queryString(req.query.entityId),
        action: queryString(req.query.action),
        page: queryNumber(req.query.page),
        pageSize: queryNumber(req.query.pageSize),
      }),
    );
  };

  searchExecutions = async (req: Request, res: Response): Promise<void> => {
    const parsed = executionSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.platform.searchExecutions(actorOf(req), this.workspace(req), parsed.data));
  };

  bulkExecutions = async (req: Request, res: Response): Promise<void> => {
    const parsed = bulkExecutionBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.platform.bulkExecutions(actorOf(req), this.workspace(req), parsed.data));
  };

  pruneExecutions = async (req: Request, res: Response): Promise<void> => {
    const parsed = pruneExecutionsBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.platform.pruneExecutions(actorOf(req), this.workspace(req), parsed.data.olderThanDays));
  };

  insights = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.platform.insightsReport(actorOf(req), this.workspace(req), queryNumber(req.query.days) ?? 30));
  };

  apps = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.platform.apps(actorOf(req), this.workspace(req)));
  };

  endpoints = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.platform.endpoints(actorOf(req), this.workspace(req), req.query));
  };

  exportWorkflow = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.platform.exportWorkflow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  importWorkflow = async (req: Request, res: Response): Promise<void> => {
    const parsed = importWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.platform.importWorkflow(actorOf(req), this.workspace(req), parsed.data));
  };
}
