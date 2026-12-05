import type { Request, Response } from 'express';

import {
  auditQuerySchema,
  deviceBodySchema,
  devicePatchSchema,
  settingsBodySchema,
} from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { AttendanceSettingsService } from '../../../services/people/time/attendance-settings.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class AttendanceSettingsController extends BaseController {
  constructor(private readonly settings: AttendanceSettingsService) {
    super();
  }

  getSettings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.settings.getSettings(actorOf(req), workspaceParam(req)));
  };

  updateSettings = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.settings.updateSettings(actorOf(req), workspaceParam(req), parse(settingsBodySchema, req.body)),
    );
  };

  listDevices = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.settings.listDevices(actorOf(req), workspaceParam(req)));
  };

  createDevice = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.settings.createDevice(actorOf(req), workspaceParam(req), parse(deviceBodySchema, req.body)),
    );
  };

  updateDevice = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.settings.updateDevice(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'deviceId'),
        parse(devicePatchSchema, req.body),
      ),
    );
  };

  deleteDevice = async (req: Request, res: Response): Promise<void> => {
    await this.settings.deleteDevice(actorOf(req), workspaceParam(req), idParam(req, 'deviceId'));
    this.noContent(res);
  };

  audit = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.settings.audit(
        actorOf(req),
        workspaceParam(req),
        parse(auditQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };
}
