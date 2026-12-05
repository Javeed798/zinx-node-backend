import type { Request, Response } from 'express';

import {
  createPromotionBodySchema,
  listPromotionsQuerySchema,
  rejectBodySchema,
  reviewNoteBodySchema,
  updatePromotionBodySchema,
} from '../../../dtos/people/extended/promotion.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { PromotionService } from '../../../services/people/extended/promotion.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class PromotionController extends BaseController {
  constructor(private readonly promotions: PromotionService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.promotions.list(actorOf(req), workspaceParam(req), parse(listPromotionsQuerySchema, req.query), readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.get(actorOf(req), workspaceParam(req), idParam(req, 'promotionId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.promotions.create(actorOf(req), workspaceParam(req), parse(createPromotionBodySchema, req.body)),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.promotions.update(actorOf(req), workspaceParam(req), idParam(req, 'promotionId'), parse(updatePromotionBodySchema, req.body)),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.submit(actorOf(req), workspaceParam(req), idParam(req, 'promotionId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    const body = parse(reviewNoteBodySchema, req.body ?? {});
    this.ok(res, await this.promotions.approve(actorOf(req), workspaceParam(req), idParam(req, 'promotionId'), body.note));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    const body = parse(rejectBodySchema, req.body ?? {});
    this.ok(res, await this.promotions.reject(actorOf(req), workspaceParam(req), idParam(req, 'promotionId'), body.reason));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.cancel(actorOf(req), workspaceParam(req), idParam(req, 'promotionId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.promotions.export(actorOf(req), workspaceParam(req)));
  };
}
