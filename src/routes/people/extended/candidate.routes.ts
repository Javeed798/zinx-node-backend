import { Router } from 'express';

import type { CandidateController } from '../../../controllers/people/extended/candidate.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { CANDIDATES_SLUG } from '../../../services/people/extended/candidate.service.js';

export class CandidateRoutes {
  readonly router: Router;

  constructor(candidates: CandidateController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(CANDIDATES_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(CANDIDATES_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/candidates';

    r.get(`${base}/overview`, read, candidates.overview);
    r.get(`${base}/analytics`, hr, candidates.analytics);
    r.get(`${base}/export`, hr, candidates.export);
    r.get(base, read, candidates.list);
    r.post(base, read, candidates.create);
    r.get(`${base}/:candidateId`, read, candidates.get);
    r.patch(`${base}/:candidateId`, read, candidates.patch);
    r.post(`${base}/:candidateId/submit`, read, candidates.submit);
    r.post(`${base}/:candidateId/approve`, read, candidates.approve);
    r.post(`${base}/:candidateId/reject`, read, candidates.reject);
    r.post(`${base}/:candidateId/cancel`, read, candidates.cancel);
  }
}
