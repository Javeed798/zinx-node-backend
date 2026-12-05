import { Router } from 'express';

import type { PromotionController } from '../../../controllers/people/extended/promotion.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { PROMOTIONS_SLUG } from '../../../services/people/extended/promotion.service.js';

export class PromotionRoutes {
  readonly router: Router;

  constructor(promotions: PromotionController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(PROMOTIONS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(PROMOTIONS_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/promotions';

    r.get(`${base}/overview`, read, promotions.overview);
    r.get(`${base}/analytics`, hr, promotions.analytics);
    r.get(`${base}/export`, hr, promotions.export);
    r.get(base, read, promotions.list);
    r.post(base, read, promotions.create);
    r.get(`${base}/:promotionId`, read, promotions.get);
    r.patch(`${base}/:promotionId`, read, promotions.patch);
    r.post(`${base}/:promotionId/submit`, read, promotions.submit);
    r.post(`${base}/:promotionId/approve`, read, promotions.approve);
    r.post(`${base}/:promotionId/reject`, read, promotions.reject);
    r.post(`${base}/:promotionId/cancel`, read, promotions.cancel);
  }
}
