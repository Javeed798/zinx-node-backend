import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  adjustBalanceBodySchema,
  balancesQuerySchema,
  decisionBodySchema,
  ledgerQuerySchema,
  listAccrualsQuerySchema,
  listByStatusQuerySchema,
  manualAccrualBodySchema,
  requestCarryforwardBodySchema,
  rejectBodySchema,
  runAccrualBodySchema,
  runCarryforwardBodySchema,
} from '../../dtos/people/leave.schema.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import type { LeaveAccrualService } from '../../services/people/leave-accrual.service.js';
import type { LeaveBalanceService } from '../../services/people/leave-balance.service.js';
import type { LeaveCarryforwardService } from '../../services/people/leave-carryforward.service.js';
import { BaseController } from '../base.controller.js';
import { idParam, parse, workspaceParam } from './leave-parse.js';

const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });
const optionalReason = z.object({ reason: z.string().trim().max(1000).nullable().optional() });

/** Balances, ledger, accruals and carry-forward. */
export class LeaveBalanceController extends BaseController {
  constructor(
    private readonly balances: LeaveBalanceService,
    private readonly accruals: LeaveAccrualService,
    private readonly carry: LeaveCarryforwardService,
  ) {
    super();
  }

  mine = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.balances.mine(actorOf(req), workspaceParam(req), parse(yearQuery, req.query).year));
  };

  forEmployee = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.balances.forEmployeeId(actorOf(req), workspaceParam(req), idParam(req, 'employeeId'), parse(yearQuery, req.query).year),
    );
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.balances.list(actorOf(req), workspaceParam(req), parse(balancesQuerySchema, req.query), readPage(req.query)));
  };

  ledger = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.balances.statement(actorOf(req), workspaceParam(req), parse(ledgerQuerySchema, req.query), readPage(req.query)));
  };

  adjust = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.balances.adjust(actorOf(req), workspaceParam(req), parse(adjustBalanceBodySchema, req.body)));
  };

  // -- accruals --------------------------------------------------------------

  listAccruals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.accruals.list(actorOf(req), workspaceParam(req), parse(listAccrualsQuerySchema, req.query), readPage(req.query)));
  };

  grantAccrual = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.accruals.grant(actorOf(req), workspaceParam(req), parse(manualAccrualBodySchema, req.body)));
  };

  runAccruals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.accruals.run(actorOf(req), workspaceParam(req), parse(runAccrualBodySchema, req.body ?? {})));
  };

  accrualRuns = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.accruals.runs(actorOf(req), workspaceParam(req)));
  };

  // -- carry-forward ---------------------------------------------------------

  listCarryforwards = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.carry.list(actorOf(req), workspaceParam(req), parse(listByStatusQuerySchema, req.query), readPage(req.query)));
  };

  requestCarryforward = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.carry.request(actorOf(req), workspaceParam(req), parse(requestCarryforwardBodySchema, req.body)));
  };

  approveCarryforward = async (req: Request, res: Response): Promise<void> => {
    parse(decisionBodySchema, req.body ?? {});
    this.ok(res, await this.carry.approve(actorOf(req), workspaceParam(req), idParam(req, 'carryforwardId')));
  };

  rejectCarryforward = async (req: Request, res: Response): Promise<void> => {
    const body = parse(rejectBodySchema, req.body ?? {});
    this.ok(res, await this.carry.reject(actorOf(req), workspaceParam(req), idParam(req, 'carryforwardId'), body.reason));
  };

  cancelCarryforward = async (req: Request, res: Response): Promise<void> => {
    parse(optionalReason, req.body ?? {});
    this.ok(res, await this.carry.cancel(actorOf(req), workspaceParam(req), idParam(req, 'carryforwardId')));
  };

  runCarryforwards = async (req: Request, res: Response): Promise<void> => {
    const body = parse(runCarryforwardBodySchema, req.body);
    this.ok(res, await this.carry.runBulk(actorOf(req), workspaceParam(req), body.fromYear));
  };
}
