import type { Request, Response } from 'express';

import {
  createTransferBodySchema,
  listTransfersQuerySchema,
  rejectBodySchema,
  reviewNoteBodySchema,
  updateTransferBodySchema,
} from '../../../dtos/people/extended/transfer.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { TransferService } from '../../../services/people/extended/transfer.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class TransferController extends BaseController {
  constructor(private readonly transfers: TransferService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.transfers.list(actorOf(req), workspaceParam(req), parse(listTransfersQuerySchema, req.query), readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.get(actorOf(req), workspaceParam(req), idParam(req, 'transferId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.transfers.create(actorOf(req), workspaceParam(req), parse(createTransferBodySchema, req.body)),
    );
  };

  patch = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.transfers.update(actorOf(req), workspaceParam(req), idParam(req, 'transferId'), parse(updateTransferBodySchema, req.body)),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.submit(actorOf(req), workspaceParam(req), idParam(req, 'transferId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    const body = parse(reviewNoteBodySchema, req.body ?? {});
    this.ok(res, await this.transfers.approve(actorOf(req), workspaceParam(req), idParam(req, 'transferId'), body.note));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    const body = parse(rejectBodySchema, req.body ?? {});
    this.ok(res, await this.transfers.reject(actorOf(req), workspaceParam(req), idParam(req, 'transferId'), body.reason));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.cancel(actorOf(req), workspaceParam(req), idParam(req, 'transferId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.transfers.export(actorOf(req), workspaceParam(req)));
  };
}
