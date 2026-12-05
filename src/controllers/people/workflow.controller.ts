import type { Request, Response } from 'express';

import {
  completeWorkflowBodySchema,
  listWorkflowsQuerySchema,
  remindBodySchema,
  startWorkflowBodySchema,
  updateWorkflowBodySchema,
  type WorkflowKind,
} from '../../dtos/people/workflow.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { WorkflowService } from '../../services/people/workflow.service.js';
import { BaseController } from '../base.controller.js';

export class WorkflowController extends BaseController {
  constructor(private readonly workflows: WorkflowService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private id(req: Request): string {
    return parseUuidParam(req.params.processId, 'processId');
  }

  private query(req: Request) {
    const parsed = listWorkflowsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    return parsed.data;
  }

  list =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.workflows.list(actorOf(req), this.workspace(req), kind, this.query(req), readPage(req.query)));
    };

  stats =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.workflows.stats(actorOf(req), this.workspace(req), kind));
    };

  start =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = startWorkflowBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.created(res, await this.workflows.start(actorOf(req), this.workspace(req), kind, parsed.data));
    };

  detail =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.workflows.detail(actorOf(req), this.workspace(req), kind, this.id(req)));
    };

  mine =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.workflows.mine(actorOf(req), this.workspace(req), kind));
    };

  update =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = updateWorkflowBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.workflows.update(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  complete =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = completeWorkflowBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.workflows.complete(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  cancel =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.workflows.cancel(actorOf(req), this.workspace(req), kind, this.id(req)));
    };

  remove =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      await this.workflows.remove(actorOf(req), this.workspace(req), kind, this.id(req));
      this.noContent(res);
    };

  remind =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = remindBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.workflows.remind(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data.message));
    };

  exportCsv =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const csv = await this.workflows.exportCsv(actorOf(req), this.workspace(req), kind, this.query(req));
      const stamp = new Date().toISOString().slice(0, 10);
      res
        .status(200)
        .setHeader('Content-Type', 'text/csv; charset=utf-8')
        .setHeader('Content-Disposition', `attachment; filename="${kind}-export-${stamp}.csv"`)
        .send(`\uFEFF${csv}`);
    };
}
