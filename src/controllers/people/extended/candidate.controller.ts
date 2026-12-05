import type { Request, Response } from 'express';

import {
  createCandidateBodySchema,
  listCandidatesQuerySchema,
  updateCandidateBodySchema,
} from '../../../dtos/people/extended/candidate.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { CandidateService } from '../../../services/people/extended/candidate.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class CandidateController extends BaseController {
  constructor(private readonly candidates: CandidateService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.candidates.list(actorOf(req), workspaceParam(req), parse(listCandidatesQuerySchema, req.query), readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.get(actorOf(req), workspaceParam(req), idParam(req, 'candidateId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.candidates.create(actorOf(req), workspaceParam(req), parse(createCandidateBodySchema, req.body)),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.candidates.update(actorOf(req), workspaceParam(req), idParam(req, 'candidateId'), parse(updateCandidateBodySchema, req.body)),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.submit(actorOf(req), workspaceParam(req), idParam(req, 'candidateId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.approve(actorOf(req), workspaceParam(req), idParam(req, 'candidateId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.reject(actorOf(req), workspaceParam(req), idParam(req, 'candidateId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.cancel(actorOf(req), workspaceParam(req), idParam(req, 'candidateId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.candidates.export(actorOf(req), workspaceParam(req)));
  };
}
