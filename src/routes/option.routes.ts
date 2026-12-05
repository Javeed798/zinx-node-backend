import { Router } from 'express';

import type { OptionController } from '../controllers/option.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';

export class OptionRoutes {
  readonly router: Router;

  constructor(controller: OptionController, requireAuth: RequireAuthMiddleware) {
    this.router = Router();
    this.router.use(requireAuth.handler);
    this.router.get('/', controller.list);
    this.router.post('/', controller.create);
    this.router.patch('/:id', controller.rename);
    this.router.delete('/:id', controller.remove);
  }
}
