import type { Request, Response } from 'express';

import {
  createAnnouncementBodySchema,
  listAnnouncementsQuerySchema,
  updateAnnouncementBodySchema,
} from '../../dtos/people/announcement.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { AnnouncementService } from '../../services/people/announcement.service.js';
import { BaseController } from '../base.controller.js';

export class AnnouncementController extends BaseController {
  constructor(private readonly announcements: AnnouncementService) {
    super();
  }

  private ws(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const parsed = listAnnouncementsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.announcements.list(actorOf(req), this.ws(req), parsed.data, readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.announcements.get(actorOf(req), this.ws(req), parseUuidParam(req.params.announcementId, 'announcementId')),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createAnnouncementBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.announcements.create(actorOf(req), this.ws(req), parsed.data));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateAnnouncementBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.announcements.update(
        actorOf(req),
        this.ws(req),
        parseUuidParam(req.params.announcementId, 'announcementId'),
        parsed.data,
      ),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.announcements.remove(actorOf(req), this.ws(req), parseUuidParam(req.params.announcementId, 'announcementId'));
    this.noContent(res);
  };
}
