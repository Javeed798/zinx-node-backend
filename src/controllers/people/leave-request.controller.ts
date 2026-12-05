import type { Request, Response } from 'express';

import {
  cancelBodySchema,
  createLeaveRequestBodySchema,
  decisionBodySchema,
  listLeaveRequestsQuerySchema,
  previewLeaveQuerySchema,
  rejectBodySchema,
} from '../../dtos/people/leave.schema.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import type { LeaveRequestService } from '../../services/people/leave-request.service.js';
import { BaseController } from '../base.controller.js';
import { idParam, parse, workspaceParam } from './leave-parse.js';

export class LeaveRequestController extends BaseController {
  constructor(private readonly requests: LeaveRequestService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.requests.list(actorOf(req), workspaceParam(req), parse(listLeaveRequestsQuerySchema, req.query), readPage(req.query)),
    );
  };

  /** Alias of `?scope=approvals` (the source's `attendance/leaves/pending`). */
  pending = async (req: Request, res: Response): Promise<void> => {
    const query = parse(listLeaveRequestsQuerySchema, { ...req.query, scope: 'approvals' });
    this.ok(res, await this.requests.list(actorOf(req), workspaceParam(req), query, readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.requests.get(actorOf(req), workspaceParam(req), idParam(req, 'requestId')));
  };

  preview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.requests.preview(actorOf(req), workspaceParam(req), parse(previewLeaveQuerySchema, req.query)));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.requests.create(actorOf(req), workspaceParam(req), parse(createLeaveRequestBodySchema, req.body)));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    const body = parse(decisionBodySchema, req.body ?? {});
    this.ok(res, await this.requests.approve(actorOf(req), workspaceParam(req), idParam(req, 'requestId'), body.comment));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    const body = parse(rejectBodySchema, req.body ?? {});
    this.ok(res, await this.requests.reject(actorOf(req), workspaceParam(req), idParam(req, 'requestId'), body.reason));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const body = parse(cancelBodySchema, req.body ?? {});
    this.ok(res, await this.requests.cancel(actorOf(req), workspaceParam(req), idParam(req, 'requestId'), body.reason));
  };
}
