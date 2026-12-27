import type { Request, Response } from 'express';

import { callbackBodySchema, evalCaseBodySchema, evalDatasetBodySchema } from '../dtos/automation-scale.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { AutomationScaleService } from '../services/automation-scale.service.js';
import { BaseController } from './base.controller.js';

export class AutomationScaleController extends BaseController {
  constructor(private readonly scale: AutomationScaleService) {
    super();
  }

  private workspace(req: Request) {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  datasets = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.scale.listDatasets(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  createDataset = async (req: Request, res: Response): Promise<void> => {
    const parsed = evalDatasetBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.scale.createDataset(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parsed.data,
      ),
    );
  };

  deleteDataset = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.scale.deleteDataset(actorOf(req), this.workspace(req), parseUuidParam(req.params.datasetId, 'datasetId')));
  };

  addCase = async (req: Request, res: Response): Promise<void> => {
    const parsed = evalCaseBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.scale.addCase(actorOf(req), this.workspace(req), parseUuidParam(req.params.datasetId, 'datasetId'), parsed.data),
    );
  };

  deleteCase = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.scale.deleteCase(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.datasetId, 'datasetId'),
        parseUuidParam(req.params.caseId, 'caseId'),
      ),
    );
  };

  runDataset = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.scale.runDataset(actorOf(req), this.workspace(req), parseUuidParam(req.params.datasetId, 'datasetId')));
  };

  jobs = async (req: Request, res: Response): Promise<void> => {
    const page = req.query.page === undefined ? undefined : readPage(req.query);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    this.ok(
      res,
      await this.scale.listJobs(actorOf(req), this.workspace(req), {
        page: page?.page,
        pageSize: page?.pageSize,
        status: status === 'failed' ? 'error' : status,
      }),
    );
  };

  drain = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.scale.drain(actorOf(req), this.workspace(req)));
  };

  callback = async (req: Request, res: Response): Promise<void> => {
    const parsed = callbackBodySchema.safeParse(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.scale.resumeCallback(this.workspace(req), String(req.params.token ?? ''), parsed.data));
  };
}
