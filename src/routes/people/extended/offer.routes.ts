import { Router } from 'express';

import type { OfferController } from '../../../controllers/people/extended/offer.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { OFFERS_SLUG } from '../../../services/people/extended/offer.service.js';

export class OfferRoutes {
  readonly router: Router;

  constructor(offers: OfferController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(OFFERS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(OFFERS_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/offers';

    r.get(`${base}/overview`, read, offers.overview);
    r.get(`${base}/analytics`, hr, offers.analytics);
    r.get(`${base}/export`, hr, offers.export);
    r.get(base, read, offers.list);
    r.post(base, read, offers.create);
    r.get(`${base}/:offerId`, read, offers.get);
    r.patch(`${base}/:offerId`, read, offers.patch);
    r.post(`${base}/:offerId/submit`, read, offers.submit);
    r.post(`${base}/:offerId/approve`, read, offers.approve);
    r.post(`${base}/:offerId/reject`, read, offers.reject);
    r.post(`${base}/:offerId/cancel`, read, offers.cancel);
  }
}
