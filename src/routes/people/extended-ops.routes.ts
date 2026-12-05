import { Router } from 'express';

import type { OpsExtendedController } from '../../controllers/people/extended/ops.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import {
  ASSETS_SLUG,
  COMPLIANCE_SLUG,
  CONTRACTS_SLUG,
  ENGAGEMENT_SLUG,
  LEARNING_SLUG,
  POLICIES_SLUG,
  REQUESTS_SLUG,
} from '../../services/people/extended/ops.service.js';

export class ExtendedOpsRoutes {
  readonly router: Router;

  constructor(c: OpsExtendedController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const r = this.router;

    const contractsRead = permit.require(CONTRACTS_SLUG, AccessLevel.READ).handler;
    r.get('/contracts/overview', contractsRead, c.contractsOverview);
    r.get('/contracts/analytics', contractsRead, c.contractsAnalytics);
    r.get('/contracts/export', contractsRead, c.contractsExport);
    r.get('/contracts', contractsRead, c.contractsList);
    r.post('/contracts', contractsRead, c.contractsCreate);
    r.get('/contracts/:id', contractsRead, c.contractsGet);
    r.patch('/contracts/:id', contractsRead, c.contractsUpdate);

    const assetsRead = permit.require(ASSETS_SLUG, AccessLevel.READ).handler;
    r.get('/assets/overview', assetsRead, c.assetsOverview);
    r.get('/assets/analytics', assetsRead, c.assetsAnalytics);
    r.get('/assets/export', assetsRead, c.assetsExport);
    r.get('/assets', assetsRead, c.assetsList);
    r.post('/assets', assetsRead, c.assetsCreate);
    r.get('/assets/:id', assetsRead, c.assetsGet);
    r.patch('/assets/:id', assetsRead, c.assetsUpdate);

    const engagementRead = permit.require(ENGAGEMENT_SLUG, AccessLevel.READ).handler;
    r.get('/engagement/overview', engagementRead, c.engagementOverview);
    r.get('/engagement/analytics', engagementRead, c.engagementAnalytics);
    r.get('/engagement/export', engagementRead, c.engagementExport);
    r.get('/engagement', engagementRead, c.engagementList);
    r.post('/engagement', engagementRead, c.engagementCreate);
    r.get('/engagement/:id', engagementRead, c.engagementGet);
    r.patch('/engagement/:id', engagementRead, c.engagementUpdate);
    r.post('/engagement/:id/respond', engagementRead, c.engagementRespond);

    const requestsRead = permit.require(REQUESTS_SLUG, AccessLevel.READ).handler;
    r.get('/requests/overview', requestsRead, c.requestsOverview);
    r.get('/requests/analytics', requestsRead, c.requestsAnalytics);
    r.get('/requests/export', requestsRead, c.requestsExport);
    r.get('/requests', requestsRead, c.requestsList);
    r.post('/requests', requestsRead, c.requestsCreate);
    r.get('/requests/:id', requestsRead, c.requestsGet);
    r.patch('/requests/:id', requestsRead, c.requestsUpdate);

    const complianceRead = permit.require(COMPLIANCE_SLUG, AccessLevel.READ).handler;
    r.get('/compliance/overview', complianceRead, c.complianceOverview);
    r.get('/compliance/analytics', complianceRead, c.complianceAnalytics);
    r.get('/compliance/export', complianceRead, c.complianceExport);
    r.get('/compliance', complianceRead, c.complianceList);
    r.post('/compliance', complianceRead, c.complianceCreate);
    r.get('/compliance/:id', complianceRead, c.complianceGet);
    r.patch('/compliance/:id', complianceRead, c.complianceUpdate);

    const policiesRead = permit.require(POLICIES_SLUG, AccessLevel.READ).handler;
    r.get('/policies/overview', policiesRead, c.policiesOverview);
    r.get('/policies/analytics', policiesRead, c.policiesAnalytics);
    r.get('/policies/export', policiesRead, c.policiesExport);
    r.get('/policies', policiesRead, c.policiesList);
    r.post('/policies', policiesRead, c.policiesCreate);
    r.get('/policies/:id', policiesRead, c.policiesGet);
    r.patch('/policies/:id', policiesRead, c.policiesUpdate);
    r.post('/policies/:id/acknowledge', policiesRead, c.policiesAcknowledge);

    const learningRead = permit.require(LEARNING_SLUG, AccessLevel.READ).handler;
    r.get('/learning/overview', learningRead, c.learningOverview);
    r.get('/learning/analytics', learningRead, c.learningAnalytics);
    r.get('/learning/export', learningRead, c.learningExport);
    r.get('/learning', learningRead, c.learningList);
    r.post('/learning', learningRead, c.learningCreate);
    r.get('/learning/:id', learningRead, c.learningGet);
    r.patch('/learning/:id', learningRead, c.learningUpdate);
    r.post('/learning/:id/enroll', learningRead, c.learningEnroll);
    r.post('/learning/:id/complete', learningRead, c.learningComplete);
  }
}
