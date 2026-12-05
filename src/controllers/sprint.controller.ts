import type { Request, Response } from 'express';

import {
  backlogListQuerySchema,
  createSprintBodySchema,
  reorderBacklogBodySchema,
  sprintListQuerySchema,
  sprintTasksBodySchema,
  updateSprintBodySchema,
  updateSprintTaskBodySchema,
} from '../dtos/sprint.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { SprintService } from '../services/sprint.service.js';
import { BaseController } from './base.controller.js';

export class SprintController extends BaseController {
  constructor(private readonly sprints: SprintService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const parsed = sprintListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.sprints.list(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.sprints.overview(actorOf(req), this.workspace(req)));
  };

  backlog = async (req: Request, res: Response): Promise<void> => {
    const parsed = backlogListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sprints.backlog(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)),
    );
  };

  reorderBacklog = async (req: Request, res: Response): Promise<void> => {
    const parsed = reorderBacklogBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    await this.sprints.reorderBacklog(actorOf(req), this.workspace(req), parsed.data);
    this.noContent(res);
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sprints.get(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sprintId, 'sprintId'),
      ),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSprintBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.sprints.create(actorOf(req), this.workspace(req), parsed.data));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateSprintBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sprints.update(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sprintId, 'sprintId'),
        parsed.data,
      ),
    );
  };

  start = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sprints.start(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sprintId, 'sprintId'),
      ),
    );
  };

  complete = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sprints.complete(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sprintId, 'sprintId'),
      ),
    );
  };

  addTasks = async (req: Request, res: Response): Promise<void> => {
    const parsed = sprintTasksBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sprints.addTasks(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sprintId, 'sprintId'),
        parsed.data.taskIds,
      ),
    );
  };

  removeTask = async (req: Request, res: Response): Promise<void> => {
    await this.sprints.removeTask(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.sprintId, 'sprintId'),
      parseUuidParam(req.params.taskId, 'taskId'),
    );
    this.noContent(res);
  };

  updateTask = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateSprintTaskBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    await this.sprints.updateTaskPoints(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.sprintId, 'sprintId'),
      parseUuidParam(req.params.taskId, 'taskId'),
      parsed.data.storyPoints ?? null,
    );
    this.noContent(res);
  };
}
