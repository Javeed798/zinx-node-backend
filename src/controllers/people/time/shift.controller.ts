import type { Request, Response } from 'express';

import { decisionBodySchema } from '../../../dtos/people/time/attendance.schema.js';
import {
  assignShiftBodySchema,
  createShiftBodySchema,
  rotateBodySchema,
  rosterQuerySchema,
  swapBodySchema,
  swapListQuerySchema,
  unassignShiftBodySchema,
  updateShiftBodySchema,
} from '../../../dtos/people/time/shift.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { ShiftService } from '../../../services/people/time/shift.service.js';
import type { ShiftSwapService } from '../../../services/people/time/shift-swap.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class ShiftController extends BaseController {
  constructor(
    private readonly shifts: ShiftService,
    private readonly swaps: ShiftSwapService,
  ) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.shifts.list(actorOf(req), workspaceParam(req)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.shifts.get(actorOf(req), workspaceParam(req), idParam(req, 'shiftId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.shifts.create(actorOf(req), workspaceParam(req), parse(createShiftBodySchema, req.body)));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.shifts.update(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'shiftId'),
        parse(updateShiftBodySchema, req.body),
      ),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.shifts.remove(actorOf(req), workspaceParam(req), idParam(req, 'shiftId'));
    this.noContent(res);
  };

  assign = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.shifts.assign(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'shiftId'),
        parse(assignShiftBodySchema, req.body),
      ),
    );
  };

  unassign = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.shifts.unassign(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'shiftId'),
        parse(unassignShiftBodySchema, req.body),
      ),
    );
  };

  rotate = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.shifts.rotate(actorOf(req), workspaceParam(req), parse(rotateBodySchema, req.body)));
  };

  roster = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.shifts.roster(actorOf(req), workspaceParam(req), parse(rosterQuerySchema, req.query)));
  };

  listSwaps = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.swaps.list(
        actorOf(req),
        workspaceParam(req),
        parse(swapListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  createSwap = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.swaps.create(actorOf(req), workspaceParam(req), parse(swapBodySchema, req.body)));
  };

  approveSwap = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.swaps.approve(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'swapId'),
        parse(decisionBodySchema, req.body ?? {}),
      ),
    );
  };

  rejectSwap = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.swaps.reject(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'swapId'),
        parse(decisionBodySchema, req.body ?? {}),
      ),
    );
  };

  cancelSwap = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.swaps.cancel(actorOf(req), workspaceParam(req), idParam(req, 'swapId')));
  };
}
