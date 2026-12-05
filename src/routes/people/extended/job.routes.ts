import { Router } from 'express';

import type { JobController } from '../../../controllers/people/extended/job.controller.js';
import type { RequirePermissionFactory } from '../../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { JOBS_SLUG } from '../../../services/people/extended/job.service.js';

export class JobRoutes {
  readonly router: Router;

  constructor(jobs: JobController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(JOBS_SLUG, AccessLevel.READ).handler;
    const hr = permit.require(JOBS_SLUG, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/jobs';

    r.get(`${base}/overview`, read, jobs.overview);
    r.get(`${base}/analytics`, hr, jobs.analytics);
    r.get(`${base}/export`, hr, jobs.export);
    r.get(base, read, jobs.list);
    r.post(base, read, jobs.create);
    r.get(`${base}/:jobId`, read, jobs.get);
    r.patch(`${base}/:jobId`, read, jobs.patch);
    r.post(`${base}/:jobId/submit`, read, jobs.submit);
    r.post(`${base}/:jobId/approve`, read, jobs.approve);
    r.post(`${base}/:jobId/reject`, read, jobs.reject);
    r.post(`${base}/:jobId/cancel`, read, jobs.cancel);
  }
}
