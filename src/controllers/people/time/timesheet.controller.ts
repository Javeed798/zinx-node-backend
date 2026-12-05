import type { Request, Response } from 'express';

import {
  createEntryBodySchema,
  reviewBodySchema,
  sheetListQuerySchema,
  submitBodySchema,
  taskOptionsQuerySchema,
  timeReportQuerySchema,
  updateEntryBodySchema,
  weekQuerySchema,
} from '../../../dtos/people/time/timesheet.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { TimesheetService } from '../../../services/people/time/timesheet.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class TimesheetController extends BaseController {
  constructor(private readonly timesheets: TimesheetService) {
    super();
  }

  week = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.timesheets.week(actorOf(req), workspaceParam(req), parse(weekQuerySchema, req.query)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.list(
        actorOf(req),
        workspaceParam(req),
        parse(sheetListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  report = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.report(actorOf(req), workspaceParam(req), parse(timeReportQuerySchema, req.query)),
    );
  };

  taskOptions = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.taskOptions(actorOf(req), workspaceParam(req), parse(taskOptionsQuerySchema, req.query)),
    );
  };

  createEntry = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.timesheets.createEntry(actorOf(req), workspaceParam(req), parse(createEntryBodySchema, req.body)),
    );
  };

  updateEntry = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.updateEntry(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'entryId'),
        parse(updateEntryBodySchema, req.body),
      ),
    );
  };

  deleteEntry = async (req: Request, res: Response): Promise<void> => {
    await this.timesheets.deleteEntry(actorOf(req), workspaceParam(req), idParam(req, 'entryId'));
    this.noContent(res);
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.timesheets.submit(actorOf(req), workspaceParam(req), parse(submitBodySchema, req.body)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.timesheets.get(actorOf(req), workspaceParam(req), idParam(req, 'sheetId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.approve(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'sheetId'),
        parse(reviewBodySchema, req.body ?? {}),
      ),
    );
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.timesheets.reject(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'sheetId'),
        parse(reviewBodySchema, req.body ?? {}),
      ),
    );
  };
}
