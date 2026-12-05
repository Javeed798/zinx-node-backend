import type { Request, Response } from 'express';

import { createTemplateBodySchema, updateTemplateBodySchema, type WorkflowKind } from '../../dtos/people/workflow.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { WorkflowTemplateService } from '../../services/people/workflow-template.service.js';
import { BaseController } from '../base.controller.js';

export class WorkflowTemplateController extends BaseController {
  constructor(private readonly templates: WorkflowTemplateService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private id(req: Request): string {
    return parseUuidParam(req.params.templateId, 'templateId');
  }

  list =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.templates.list(actorOf(req), this.workspace(req), kind, req.query.all === 'true'));
    };

  get =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.templates.get(actorOf(req), this.workspace(req), kind, this.id(req)));
    };

  create =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = createTemplateBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.created(res, await this.templates.create(actorOf(req), this.workspace(req), kind, parsed.data));
    };

  update =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      const parsed = updateTemplateBodySchema.safeParse(req.body);
      if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
      this.ok(res, await this.templates.update(actorOf(req), this.workspace(req), kind, this.id(req), parsed.data));
    };

  remove =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      await this.templates.remove(actorOf(req), this.workspace(req), kind, this.id(req));
      this.noContent(res);
    };

  seedDefaults =
    (kind: WorkflowKind) =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.templates.seedDefaults(actorOf(req), this.workspace(req), kind));
    };
}
