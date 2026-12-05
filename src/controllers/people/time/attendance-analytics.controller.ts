import type { Request, Response } from 'express';

import { analyticsQuerySchema, exportQuerySchema, reportQuerySchema } from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import type { AttendanceAnalyticsService } from '../../../services/people/time/attendance-analytics.service.js';
import { BaseController } from '../../base.controller.js';
import { parse, workspaceParam } from '../leave-parse.js';

export class AttendanceAnalyticsController extends BaseController {
  constructor(private readonly reports: AttendanceAnalyticsService) {
    super();
  }

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.reports.analytics(actorOf(req), workspaceParam(req), parse(analyticsQuerySchema, req.query)),
    );
  };

  report = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reports.report(actorOf(req), workspaceParam(req), parse(reportQuerySchema, req.query)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    const query = parse(exportQuerySchema, req.query);
    const result = await this.reports.export(actorOf(req), workspaceParam(req), query);
    if (result.format === 'json') {
      this.ok(res, { items: result.items });
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.status(200).send(result.body);
  };
}
