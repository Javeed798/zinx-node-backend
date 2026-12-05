import type { Request, Response } from 'express';

import {
  correctionBodySchema,
  correctionListQuerySchema,
  decisionBodySchema,
} from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { AttendanceCorrectionService } from '../../../services/people/time/attendance-correction.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class AttendanceCorrectionController extends BaseController {
  constructor(private readonly corrections: AttendanceCorrectionService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.corrections.list(
        actorOf(req),
        workspaceParam(req),
        parse(correctionListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.corrections.create(actorOf(req), workspaceParam(req), parse(correctionBodySchema, req.body)),
    );
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.corrections.approve(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'correctionId'),
        parse(decisionBodySchema, req.body ?? {}),
      ),
    );
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.corrections.reject(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'correctionId'),
        parse(decisionBodySchema, req.body ?? {}),
      ),
    );
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.corrections.cancel(actorOf(req), workspaceParam(req), idParam(req, 'correctionId')));
  };
}
