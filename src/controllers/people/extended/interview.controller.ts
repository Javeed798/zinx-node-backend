import type { Request, Response } from 'express';

import {
  completeInterviewBodySchema,
  createInterviewBodySchema,
  listInterviewsQuerySchema,
  updateInterviewBodySchema,
} from '../../../dtos/people/extended/interview.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { InterviewService } from '../../../services/people/extended/interview.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class InterviewController extends BaseController {
  constructor(private readonly interviews: InterviewService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.interviews.list(actorOf(req), workspaceParam(req), parse(listInterviewsQuerySchema, req.query), readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.get(actorOf(req), workspaceParam(req), idParam(req, 'interviewId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.interviews.create(actorOf(req), workspaceParam(req), parse(createInterviewBodySchema, req.body)),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.interviews.update(actorOf(req), workspaceParam(req), idParam(req, 'interviewId'), parse(updateInterviewBodySchema, req.body)),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.submit(actorOf(req), workspaceParam(req), idParam(req, 'interviewId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.approve(actorOf(req), workspaceParam(req), idParam(req, 'interviewId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.reject(actorOf(req), workspaceParam(req), idParam(req, 'interviewId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.cancel(actorOf(req), workspaceParam(req), idParam(req, 'interviewId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.interviews.export(actorOf(req), workspaceParam(req)));
  };
}
