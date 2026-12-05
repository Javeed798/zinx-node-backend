import { Router } from 'express';

import type { InterviewController } from '../../../controllers/people/extended/interview.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { INTERVIEWS_SLUG } from '../../../services/people/extended/interview.service.js';

export class InterviewRoutes {
  readonly router: Router;

  constructor(interviews: InterviewController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(INTERVIEWS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(INTERVIEWS_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/interviews';

    r.get(`${base}/overview`, read, interviews.overview);
    r.get(`${base}/analytics`, hr, interviews.analytics);
    r.get(`${base}/export`, hr, interviews.export);
    r.get(base, read, interviews.list);
    r.post(base, read, interviews.create);
    r.get(`${base}/:interviewId`, read, interviews.get);
    r.patch(`${base}/:interviewId`, read, interviews.patch);
    r.post(`${base}/:interviewId/submit`, read, interviews.submit);
    r.post(`${base}/:interviewId/approve`, read, interviews.approve);
    r.post(`${base}/:interviewId/reject`, read, interviews.reject);
    r.post(`${base}/:interviewId/cancel`, read, interviews.cancel);
  }
}
