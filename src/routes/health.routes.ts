import { Router } from 'express';

import type { HealthController } from '../controllers/health.controller.js';

export class HealthRoutes {
  readonly router: Router;

  constructor(controller: HealthController) {
    this.router = Router();
    this.router.get('/', controller.get);
  }
}
