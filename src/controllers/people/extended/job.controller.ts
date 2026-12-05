import type { Request, Response } from 'express';

import { createJobBodySchema, listJobsQuerySchema, updateJobBodySchema } from '../../../dtos/people/extended/job.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { JobService } from '../../../services/people/extended/job.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class JobController extends BaseController {
  constructor(private readonly jobs: JobService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.list(actorOf(req), workspaceParam(req), parse(listJobsQuerySchema, req.query), readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.get(actorOf(req), workspaceParam(req), idParam(req, 'jobId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.jobs.create(actorOf(req), workspaceParam(req), parse(createJobBodySchema, req.body)));
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.update(actorOf(req), workspaceParam(req), idParam(req, 'jobId'), parse(updateJobBodySchema, req.body)));
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.submit(actorOf(req), workspaceParam(req), idParam(req, 'jobId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.approve(actorOf(req), workspaceParam(req), idParam(req, 'jobId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.reject(actorOf(req), workspaceParam(req), idParam(req, 'jobId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.cancel(actorOf(req), workspaceParam(req), idParam(req, 'jobId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.jobs.export(actorOf(req), workspaceParam(req)));
  };
}
