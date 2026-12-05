import type { Request, Response } from 'express';

import {
  calendarRangeQuerySchema,
  createCalendarEventBodySchema,
  updateCalendarEventBodySchema,
} from '../dtos/calendar.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { CalendarService } from '../services/calendar.service.js';
import { BaseController } from './base.controller.js';

export class CalendarController extends BaseController {
  constructor(private readonly calendar: CalendarService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  feed = async (req: Request, res: Response): Promise<void> => {
    const parsed = calendarRangeQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.calendar.feed(actorOf(req), this.workspace(req), parsed.data));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.calendar.get(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.eventId, 'eventId'),
      ),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCalendarEventBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.calendar.create(actorOf(req), this.workspace(req), parsed.data));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateCalendarEventBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.calendar.update(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.eventId, 'eventId'),
        parsed.data,
      ),
    );
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.calendar.cancel(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.eventId, 'eventId'),
      ),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.calendar.remove(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.eventId, 'eventId'),
    );
    this.noContent(res);
  };
}
