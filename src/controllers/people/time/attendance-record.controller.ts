import type { Request, Response } from 'express';

import { recordsQuerySchema } from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { AttendanceRecordService } from '../../../services/people/time/attendance-record.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class AttendanceRecordController extends BaseController {
  constructor(private readonly records: AttendanceRecordService) {
    super();
  }

  listRecords = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.records.records(
        actorOf(req),
        workspaceParam(req),
        parse(recordsQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  recordDetail = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.records.recordDetail(actorOf(req), workspaceParam(req), idParam(req, 'recordId')));
  };

  sessionDetail = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.records.sessionDetail(actorOf(req), workspaceParam(req), idParam(req, 'sessionId')));
  };

  live = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.records.live(actorOf(req), workspaceParam(req)));
  };

  managerDashboard = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.records.managerDashboard(actorOf(req), workspaceParam(req)));
  };
}
