import type { Request, Response } from 'express';

import {
  commentBodySchema,
  reassignTaskBodySchema,
  reviewTaskBodySchema,
  skipTaskBodySchema,
  submitTaskBodySchema,
  type WorkflowKind,
} from '../../dtos/people/workflow.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { DocumentService } from '../../services/people/document.service.js';
import type { WorkflowTaskService } from '../../services/people/workflow-task.service.js';
import { BaseController } from '../base.controller.js';

export class WorkflowTaskController extends BaseController {
  constructor(
    private readonly tasks: WorkflowTaskService,
    private readonly documents: DocumentService,
  ) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private id(req: Request): string {
    return parseUuidParam(req.params.taskId, 'taskId');
  }

  get =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.tasks.get(actorOf(req), this.workspace(req), kind, this.id(req)));
    };

  start =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.tasks.start(actorOf(req), this.workspace(req), kind, this.id(req)));
    };

  submit =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = submitTaskBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.tasks.submit(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  review =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = reviewTaskBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.tasks.review(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  skip =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = skipTaskBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.tasks.skip(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data.notes));
    };

  reassign =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = reassignTaskBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.tasks.reassign(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  comment =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = commentBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.created(res, await this.tasks.comment(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data.body));
    };

  upload =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const body = (req.body ?? {}) as { notes?: unknown };
      const notes = typeof body.notes === 'string' && body.notes.trim() !== '' ? body.notes.trim().slice(0, 500) : null;
      this.created(
        res,
        await this.documents.uploadForTask(actorOf(req), this.workspace(req), kind, this.id(req), notes, req.file),
      );
    };
}
