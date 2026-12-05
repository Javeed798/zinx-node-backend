import type { Request, Response } from 'express';

import {
  anomalyListQuerySchema,
  createAnomalyBodySchema,
  resolveAnomalyBodySchema,
  scanBodySchema,
} from '../../../dtos/people/time/attendance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type { AnomalyService } from '../../../services/people/time/anomaly.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class AnomalyController extends BaseController {
  constructor(private readonly anomalies: AnomalyService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.anomalies.list(
        actorOf(req),
        workspaceParam(req),
        parse(anomalyListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.anomalies.create(actorOf(req), workspaceParam(req), parse(createAnomalyBodySchema, req.body)),
    );
  };

  resolve = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.anomalies.resolve(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'anomalyId'),
        parse(resolveAnomalyBodySchema, req.body ?? {}),
      ),
    );
  };

  scan = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.anomalies.scan(actorOf(req), workspaceParam(req), parse(scanBodySchema, req.body ?? {})));
  };
}
