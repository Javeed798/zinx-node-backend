import type { Request, Response } from 'express';

import { createManpowerPlanSchema, updateManpowerPlanSchema } from '../../dtos/people/manpower.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { ManpowerService } from '../../services/people/manpower.service.js';
import { BaseController } from '../base.controller.js';

export class ManpowerController extends BaseController {
  constructor(private readonly manpower: ManpowerService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.manpower.list(actorOf(req), this.workspace(req), readPage(req.query)));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createManpowerPlanSchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.manpower.create(actorOf(req), this.workspace(req), parsed.data));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.manpower.get(actorOf(req), this.workspace(req), parseUuidParam(req.params.planId, 'planId')),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateManpowerPlanSchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.manpower.update(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.planId, 'planId'),
        parsed.data,
      ),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.manpower.remove(actorOf(req), this.workspace(req), parseUuidParam(req.params.planId, 'planId'));
    this.noContent(res);
  };
}
