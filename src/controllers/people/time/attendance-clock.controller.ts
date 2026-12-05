import type { Request, Response } from 'express';

import {
  biometricCheckinBodySchema,
  breakStartBodySchema,
  qrCheckinBodySchema,
  startBodySchema,
  stopBodySchema,
} from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import type { AttendanceClockService } from '../../../services/people/time/attendance-clock.service.js';
import { BaseController } from '../../base.controller.js';
import { parse, workspaceParam } from '../leave-parse.js';

export class AttendanceClockController extends BaseController {
  constructor(private readonly clock: AttendanceClockService) {
    super();
  }

  status = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.status(actorOf(req), workspaceParam(req)));
  };

  start = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.start(actorOf(req), workspaceParam(req), parse(startBodySchema, req.body ?? {})));
  };

  stop = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.stop(actorOf(req), workspaceParam(req), parse(stopBodySchema, req.body ?? {})));
  };

  startBreak = async (req: Request, res: Response): Promise<void> => {
    const body = parse(breakStartBodySchema, req.body ?? {});
    this.ok(res, await this.clock.startBreak(actorOf(req), workspaceParam(req), body.kind ?? 'break'));
  };

  stopBreak = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.stopBreak(actorOf(req), workspaceParam(req)));
  };

  qrCheckin = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.qrCheckin(actorOf(req), workspaceParam(req), parse(qrCheckinBodySchema, req.body)));
  };

  biometricCheckin = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.clock.biometricCheckin(actorOf(req), workspaceParam(req), parse(biometricCheckinBodySchema, req.body)),
    );
  };

  autoClose = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.clock.autoCloseAsHr(actorOf(req), workspaceParam(req)));
  };
}
