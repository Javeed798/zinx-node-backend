import type { Request, Response } from 'express';

import { grantBodySchema } from '../dtos/grant.schema.js';
import { UserNavGrantResponseDto } from '../dtos/rbac-response.dto.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { UserGrantService } from '../services/user-grant.service.js';
import { BaseController } from './base.controller.js';

export class UserGrantController extends BaseController {
  constructor(private readonly userGrantService: UserGrantService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const grants = await this.userGrantService.listByUser(
      actorOf(req),
      parseUuidParam(req.params.id, 'userId'),
    );
    this.ok(res, grants.map((grant) => new UserNavGrantResponseDto(grant)));
  };

  setGrant = async (req: Request, res: Response): Promise<void> => {
    const parsed = grantBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const grant = await this.userGrantService.setGrant(
      actorOf(req),
      parseUuidParam(req.params.id, 'userId'),
      parsed.data.navNodeId,
      parsed.data.level,
    );
    this.created(res, new UserNavGrantResponseDto(grant));
  };

  removeGrant = async (req: Request, res: Response): Promise<void> => {
    await this.userGrantService.removeGrant(
      actorOf(req),
      parseUuidParam(req.params.id, 'userId'),
      parseUuidParam(req.params.navNodeId, 'navNodeId'),
    );
    this.noContent(res);
  };
}
