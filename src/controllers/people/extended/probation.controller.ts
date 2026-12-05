import type { Request, Response } from 'express';

import {
  createProbationBodySchema,
  extendProbationBodySchema,
  listProbationsQuerySchema,
  updateProbationBodySchema,
} from '../../../dtos/people/extended/probation.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { ProbationService } from '../../../services/people/extended/probation.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class ProbationController extends BaseController {
  constructor(private readonly probations: ProbationService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.probations.list(actorOf(req), workspaceParam(req), parse(listProbationsQuerySchema, req.query), readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.get(actorOf(req), workspaceParam(req), idParam(req, 'probationId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.probations.create(actorOf(req), workspaceParam(req), parse(createProbationBodySchema, req.body)),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.probations.update(actorOf(req), workspaceParam(req), idParam(req, 'probationId'), parse(updateProbationBodySchema, req.body)),
    );
  };

  complete = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.complete(actorOf(req), workspaceParam(req), idParam(req, 'probationId')));
  };

  extend = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.probations.extend(actorOf(req), workspaceParam(req), idParam(req, 'probationId'), parse(extendProbationBodySchema, req.body)),
    );
  };

  fail = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.fail(actorOf(req), workspaceParam(req), idParam(req, 'probationId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.cancel(actorOf(req), workspaceParam(req), idParam(req, 'probationId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.probations.export(actorOf(req), workspaceParam(req)));
  };
}
