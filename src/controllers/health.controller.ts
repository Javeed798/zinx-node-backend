import type { Request, Response } from 'express';

import type { HealthService } from '../services/health.service.js';
import { BaseController } from './base.controller.js';

export class HealthController extends BaseController {
  constructor(private readonly healthService: HealthService) {
    super();
  }

  get = async (_req: Request, res: Response): Promise<void> => {
    const body = await this.healthService.getHealth();
    const statusCode = body.checks.postgres === 'up' ? 200 : 503;
    this.send(res, statusCode, body);
  };
}
