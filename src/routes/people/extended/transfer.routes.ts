import { Router } from 'express';

import type { TransferController } from '../../../controllers/people/extended/transfer.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { TRANSFERS_SLUG } from '../../../services/people/extended/transfer.service.js';

/** Mounted under `/workspaces/:workspaceId/people` at `/transfers`. */
export class TransferRoutes {
  readonly router: Router;

  constructor(transfers: TransferController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(TRANSFERS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(TRANSFERS_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/transfers';

    r.get(`${base}/overview`, read, transfers.overview);
    r.get(`${base}/analytics`, hr, transfers.analytics);
    r.get(`${base}/export`, hr, transfers.export);
    r.get(base, read, transfers.list);
    r.post(base, read, transfers.create);
    r.get(`${base}/:transferId`, read, transfers.get);
    r.patch(`${base}/:transferId`, read, transfers.patch);
    r.post(`${base}/:transferId/submit`, read, transfers.submit);
    r.post(`${base}/:transferId/approve`, read, transfers.approve);
    r.post(`${base}/:transferId/reject`, read, transfers.reject);
    r.post(`${base}/:transferId/cancel`, read, transfers.cancel);
  }
}
