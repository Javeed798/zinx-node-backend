import type { Request, Response } from 'express';
import type { z } from 'zod';

import {
  createHolidayBodySchema,
  createLocationBodySchema,
  listHolidaysQuerySchema,
  listLocationsQuerySchema,
  updateHolidayBodySchema,
  updateLocationBodySchema,
} from '../../dtos/people/workplace.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { WorkplaceService } from '../../services/people/workplace.service.js';
import { BaseController } from '../base.controller.js';

export class WorkplaceController extends BaseController {
  constructor(private readonly workplace: WorkplaceService) {
    super();
  }

  private ws(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    return parsed.data;
  }

  listLocations = async (req: Request, res: Response): Promise<void> => {
    const query = this.parse(listLocationsQuerySchema, req.query);
    this.ok(res, await this.workplace.listLocations(actorOf(req), this.ws(req), query.includeInactive));
  };

  createLocation = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(createLocationBodySchema, req.body);
    this.created(res, await this.workplace.createLocation(actorOf(req), this.ws(req), body));
  };

  updateLocation = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(updateLocationBodySchema, req.body);
    this.ok(
      res,
      await this.workplace.updateLocation(actorOf(req), this.ws(req), parseUuidParam(req.params.locationId, 'locationId'), body),
    );
  };

  deleteLocation = async (req: Request, res: Response): Promise<void> => {
    await this.workplace.deleteLocation(actorOf(req), this.ws(req), parseUuidParam(req.params.locationId, 'locationId'));
    this.noContent(res);
  };

  listHolidays = async (req: Request, res: Response): Promise<void> => {
    const query = this.parse(listHolidaysQuerySchema, req.query);
    this.ok(res, await this.workplace.listHolidays(actorOf(req), this.ws(req), query.year ?? new Date().getFullYear()));
  };

  createHoliday = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(createHolidayBodySchema, req.body);
    this.created(res, await this.workplace.createHoliday(actorOf(req), this.ws(req), body));
  };

  updateHoliday = async (req: Request, res: Response): Promise<void> => {
    const body = this.parse(updateHolidayBodySchema, req.body);
    this.ok(
      res,
      await this.workplace.updateHoliday(actorOf(req), this.ws(req), parseUuidParam(req.params.holidayId, 'holidayId'), body),
    );
  };

  deleteHoliday = async (req: Request, res: Response): Promise<void> => {
    await this.workplace.deleteHoliday(actorOf(req), this.ws(req), parseUuidParam(req.params.holidayId, 'holidayId'));
    this.noContent(res);
  };
}
