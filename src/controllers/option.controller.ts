import type { Request, Response } from 'express';

import { isOptionKind } from '../catalog/option-catalog.js';
import { isOptionLifecycleStatus } from '../catalog/option-lifecycle.js';
import {
  createOptionBodySchema,
  updateOptionBodySchema,
} from '../dtos/option.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import { readPage } from '../http/page.js';
import type { OptionService } from '../services/option.service.js';
import { BaseController } from './base.controller.js';

export class OptionController extends BaseController {
  constructor(private readonly options: OptionService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : '';
    if (!isOptionKind(kind)) {
      throw new ValidationError({ kind: 'Choose a valid catalog' });
    }
    const assignableOnly = req.query.assignable === 'true';
    const lifecycleRaw = typeof req.query.lifecycleStatus === 'string' ? req.query.lifecycleStatus : '';
    const lifecycleStatus = isOptionLifecycleStatus(lifecycleRaw) ? lifecycleRaw : undefined;
    this.ok(
      res,
      await this.options.list(actorOf(req), kind, readPage(req.query), {
        assignableOnly,
        lifecycleStatus: assignableOnly ? undefined : lifecycleStatus,
      }),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createOptionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(res, await this.options.create(actorOf(req), parsed.data));
  };

  rename = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateOptionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.options.rename(actorOf(req), parseUuidParam(req.params.id), parsed.data),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.options.remove(actorOf(req), parseUuidParam(req.params.id));
    this.noContent(res);
  };
}
