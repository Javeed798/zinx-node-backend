import type { Request, Response } from 'express';

import { createOfferBodySchema, listOffersQuerySchema, updateOfferBodySchema } from '../../../dtos/people/extended/offer.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { OfferService } from '../../../services/people/extended/offer.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class OfferController extends BaseController {
  constructor(private readonly offers: OfferService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.list(actorOf(req), workspaceParam(req), parse(listOffersQuerySchema, req.query), readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.get(actorOf(req), workspaceParam(req), idParam(req, 'offerId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.offers.create(actorOf(req), workspaceParam(req), parse(createOfferBodySchema, req.body)));
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.update(actorOf(req), workspaceParam(req), idParam(req, 'offerId'), parse(updateOfferBodySchema, req.body)));
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.submit(actorOf(req), workspaceParam(req), idParam(req, 'offerId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.approve(actorOf(req), workspaceParam(req), idParam(req, 'offerId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.reject(actorOf(req), workspaceParam(req), idParam(req, 'offerId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.cancel(actorOf(req), workspaceParam(req), idParam(req, 'offerId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.offers.export(actorOf(req), workspaceParam(req)));
  };
}
