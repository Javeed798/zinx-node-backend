import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  approveCompOffBodySchema,
  createReminderBodySchema,
  listByStatusQuerySchema,
  listRemindersQuerySchema,
  payEncashmentBodySchema,
  rejectBodySchema,
  requestCompOffBodySchema,
  requestEncashmentBodySchema,
  runReminderBodySchema,
} from '../../dtos/people/leave.schema.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import type { LeaveCompOffService } from '../../services/people/leave-compoff.service.js';
import type { LeaveEncashmentService } from '../../services/people/leave-encashment.service.js';
import type { LeaveExpiryService } from '../../services/people/leave-expiry.service.js';
import { BaseController } from '../base.controller.js';
import { idParam, parse, workspaceParam } from './leave-parse.js';

const compOffListQuery = listByStatusQuerySchema.pick({ scope: true, status: true, employeeId: true });
const anyBody = z.object({}).passthrough();

/** Encashment, compensatory off and expiry reminders. */
export class LeaveBenefitController extends BaseController {
  constructor(
    private readonly encashments: LeaveEncashmentService,
    private readonly compOffs: LeaveCompOffService,
    private readonly expiry: LeaveExpiryService,
  ) {
    super();
  }

  // -- encashment -------------------------------------------------------------

  listEncashments = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.encashments.list(actorOf(req), workspaceParam(req), parse(listByStatusQuerySchema, req.query), readPage(req.query)));
  };

  requestEncashment = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.encashments.request(actorOf(req), workspaceParam(req), parse(requestEncashmentBodySchema, req.body)));
  };

  approveEncashment = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.encashments.approve(actorOf(req), workspaceParam(req), idParam(req, 'encashmentId')));
  };

  rejectEncashment = async (req: Request, res: Response): Promise<void> => {
    parse(anyBody, req.body ?? {});
    this.ok(res, await this.encashments.reject(actorOf(req), workspaceParam(req), idParam(req, 'encashmentId')));
  };

  cancelEncashment = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.encashments.cancel(actorOf(req), workspaceParam(req), idParam(req, 'encashmentId')));
  };

  payEncashment = async (req: Request, res: Response): Promise<void> => {
    const body = parse(payEncashmentBodySchema, req.body ?? {});
    this.ok(res, await this.encashments.markPaid(actorOf(req), workspaceParam(req), idParam(req, 'encashmentId'), body.paymentRef));
  };

  // -- comp-off ---------------------------------------------------------------

  listCompOffs = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compOffs.list(actorOf(req), workspaceParam(req), parse(compOffListQuery, req.query), readPage(req.query)));
  };

  requestCompOff = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.compOffs.request(actorOf(req), workspaceParam(req), parse(requestCompOffBodySchema, req.body)));
  };

  approveCompOff = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.compOffs.approve(actorOf(req), workspaceParam(req), idParam(req, 'compOffId'), parse(approveCompOffBodySchema, req.body ?? {})),
    );
  };

  rejectCompOff = async (req: Request, res: Response): Promise<void> => {
    const body = parse(rejectBodySchema, req.body ?? {});
    this.ok(res, await this.compOffs.reject(actorOf(req), workspaceParam(req), idParam(req, 'compOffId'), body.reason));
  };

  cancelCompOff = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compOffs.cancel(actorOf(req), workspaceParam(req), idParam(req, 'compOffId')));
  };

  // -- expiry reminders -------------------------------------------------------

  listReminders = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expiry.list(actorOf(req), workspaceParam(req), parse(listRemindersQuerySchema, req.query)));
  };

  createReminder = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.expiry.create(actorOf(req), workspaceParam(req), parse(createReminderBodySchema, req.body)));
  };

  runReminders = async (req: Request, res: Response): Promise<void> => {
    const body = parse(runReminderBodySchema, req.body ?? {});
    this.ok(res, await this.expiry.run(actorOf(req), workspaceParam(req), body.withinDays));
  };
}
