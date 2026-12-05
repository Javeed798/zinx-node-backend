import type { Request, Response } from 'express';

import { analyticsQuerySchema, calendarQuerySchema, exportQuerySchema } from '../../dtos/people/leave.schema.js';
import { actorOf } from '../../http/actor.js';
import type { LeaveReportService } from '../../services/people/leave-report.service.js';
import { BaseController } from '../base.controller.js';
import { parse, workspaceParam } from './leave-parse.js';

export class LeaveReportController extends BaseController {
  constructor(private readonly reports: LeaveReportService) {
    super();
  }

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reports.analytics(actorOf(req), workspaceParam(req), parse(analyticsQuerySchema, req.query).year));
  };

  calendar = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reports.calendar(actorOf(req), workspaceParam(req), parse(calendarQuerySchema, req.query)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    const query = parse(exportQuerySchema, req.query);
    const result = await this.reports.export(actorOf(req), workspaceParam(req), query);
    if (query.format === 'json') {
      this.ok(res, { items: result.rows });
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leave-export-${stamp}.csv"`);
    res.status(200).send(result.csv);
  };
}
