import type { Request, Response } from 'express';

import {
  createOvertimeBodySchema,
  overtimeDecisionBodySchema,
  overtimeListQuerySchema,
  overtimeSummaryQuerySchema,
  thresholdBodySchema,
} from '../../../dtos/people/time/overtime.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { OvertimeService } from '../../../services/people/time/overtime.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class OvertimeController extends BaseController {
  constructor(private readonly overtime: OvertimeService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.overtime.list(
        actorOf(req),
        workspaceParam(req),
        parse(overtimeListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  summary = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.overtime.summary(actorOf(req), workspaceParam(req), parse(overtimeSummaryQuerySchema, req.query)),
    );
  };

  alerts = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.overtime.alerts(actorOf(req), workspaceParam(req), readPage(req.query)));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.overtime.create(actorOf(req), workspaceParam(req), parse(createOvertimeBodySchema, req.body)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.overtime.get(actorOf(req), workspaceParam(req), idParam(req, 'requestId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.overtime.approve(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'requestId'),
        parse(overtimeDecisionBodySchema, req.body ?? {}),
      ),
    );
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.overtime.reject(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'requestId'),
        parse(overtimeDecisionBodySchema, req.body ?? {}),
      ),
    );
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.overtime.cancel(actorOf(req), workspaceParam(req), idParam(req, 'requestId')));
  };

  setThreshold = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.overtime.setThreshold(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'employeeId'),
        parse(thresholdBodySchema, req.body),
      ),
    );
  };
}
