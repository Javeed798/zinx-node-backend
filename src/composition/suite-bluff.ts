import { Router } from 'express';

import type { DataSource } from 'typeorm';

import { parse } from '../controllers/people/leave-parse.js';
import type { Logger } from '../common/logger.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import {
  cloudCostBody,
  dataQualityBody,
  digitalRiskBody,
  patchBody,
  saasInventoryBody,
  sampleDataBody,
  sslCertificateBody,
  SuiteBluffService,
  testAutomationBody,
  vulnerabilityBody,
} from '../services/suite-bluff.service.js';
import { routeKit } from '../supply/routes/kit.js';

function owned(prefixes: readonly string[]) {
  return (req: { path: string }, _res: unknown, next: (arg?: unknown) => void) => {
    if (!prefixes.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      next('router');
      return;
    }
    next();
  };
}

export function createSuiteBluffRouters(deps: {
  orm: DataSource;
  logger: Logger;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
  requireProduct: RequireWorkspaceProductFactory;
}): { bluff: SuiteBluffService; mounts: readonly { path: string; router: Router }[] } {
  const bluff = new SuiteBluffService(new OrmUnitOfWork(deps.orm, deps.logger));
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const work = Router({ mergeParams: true });
  work.use(owned(['/test-automation', '/ssl-certificates']));
  work.use(deps.requireAuth.handler);
  work.use(deps.requireProduct.require('wrk').handler);
  work.get('/test-automation', gate('work.test-automation', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listTestAutomation(actor(req), ws(req))));
  work.post('/test-automation', gate('work.test-automation', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createTestAutomation(actor(req), ws(req), parse(testAutomationBody, req.body))));
  work.post('/test-automation/:runId/run', gate('work.test-automation', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.runTestAutomation(actor(req), ws(req), id(req, 'runId'))));
  work.get('/ssl-certificates', gate('work.ssl-certificates', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listSslCertificates(actor(req), ws(req))));
  work.post('/ssl-certificates', gate('work.ssl-certificates', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createSslCertificate(actor(req), ws(req), parse(sslCertificateBody, req.body))));
  work.post('/ssl-certificates/:certificateId/issue', gate('work.ssl-certificates', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.issueSslCertificate(actor(req), ws(req), id(req, 'certificateId'))));

  const service = Router({ mergeParams: true });
  service.use(owned(['/patches', '/vulnerabilities']));
  service.use(deps.requireAuth.handler);
  service.use(deps.requireProduct.require('svc').handler);
  service.get('/patches', gate('service.patches', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listPatches(actor(req), ws(req))));
  service.post('/patches', gate('service.patches', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createPatch(actor(req), ws(req), parse(patchBody, req.body))));
  service.post('/patches/:patchId/apply', gate('service.patches', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.applyPatch(actor(req), ws(req), id(req, 'patchId'))));
  service.get('/vulnerabilities', gate('service.vulnerabilities', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listVulnerabilities(actor(req), ws(req))));
  service.post('/vulnerabilities', gate('service.vulnerabilities', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createVulnerability(actor(req), ws(req), parse(vulnerabilityBody, req.body))));
  service.post('/vulnerabilities/:vulnerabilityId/triage', gate('service.vulnerabilities', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.triageVulnerability(actor(req), ws(req), id(req, 'vulnerabilityId'))));

  const finance = Router({ mergeParams: true });
  finance.use(owned(['/cloud-cost']));
  finance.use(deps.requireAuth.handler);
  finance.use(deps.requireProduct.require('fin').handler);
  finance.get('/cloud-cost', gate('finance.cloud-cost', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listCloudCost(actor(req), ws(req))));
  finance.post('/cloud-cost', gate('finance.cloud-cost', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createCloudCost(actor(req), ws(req), parse(cloudCostBody, req.body))));
  finance.post('/cloud-cost/:costId/review', gate('finance.cloud-cost', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.reviewCloudCost(actor(req), ws(req), id(req, 'costId'))));

  const people = Router({ mergeParams: true });
  people.use(owned(['/saas-inventory']));
  people.use(deps.requireAuth.handler);
  people.use(deps.requireProduct.require('peo').handler);
  people.get('/saas-inventory', gate('people.saas-inventory', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listSaasInventory(actor(req), ws(req))));
  people.post('/saas-inventory', gate('people.saas-inventory', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createSaasInventory(actor(req), ws(req), parse(saasInventoryBody, req.body))));
  people.post('/saas-inventory/:inventoryId/catalog', gate('people.saas-inventory', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.catalogSaasInventory(actor(req), ws(req), id(req, 'inventoryId'))));

  const insights = Router({ mergeParams: true });
  insights.use(owned(['/digital-risk', '/data-quality', '/sample-data']));
  insights.use(deps.requireAuth.handler);
  insights.use(deps.requireProduct.require('ins').handler);
  insights.get('/digital-risk', gate('insights.digital-risk', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listDigitalRisk(actor(req), ws(req))));
  insights.post('/digital-risk', gate('insights.digital-risk', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createDigitalRisk(actor(req), ws(req), parse(digitalRiskBody, req.body))));
  insights.post('/digital-risk/:riskId/assess', gate('insights.digital-risk', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.assessDigitalRisk(actor(req), ws(req), id(req, 'riskId'))));
  insights.get('/data-quality', gate('insights.data-quality', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listDataQuality(actor(req), ws(req))));
  insights.post('/data-quality', gate('insights.data-quality', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createDataQuality(actor(req), ws(req), parse(dataQualityBody, req.body))));
  insights.post('/data-quality/:checkId/check', gate('insights.data-quality', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.checkDataQuality(actor(req), ws(req), id(req, 'checkId'))));
  insights.get('/sample-data', gate('insights.sample-data', AccessLevel.READ), async (req, res) =>
    res.json(await bluff.listSampleData(actor(req), ws(req))));
  insights.post('/sample-data', gate('insights.sample-data', AccessLevel.WRITE), async (req, res) =>
    res.status(201).json(await bluff.createSampleData(actor(req), ws(req), parse(sampleDataBody, req.body))));
  insights.post('/sample-data/:sampleId/generate', gate('insights.sample-data', AccessLevel.UPDATE), async (req, res) =>
    res.json(await bluff.generateSampleData(actor(req), ws(req), id(req, 'sampleId'))));

  return {
    bluff,
    mounts: [
      { path: '/api/v1/workspaces/:workspaceId/work', router: work },
      { path: '/api/v1/workspaces/:workspaceId/service', router: service },
      { path: '/api/v1/workspaces/:workspaceId/finance', router: finance },
      { path: '/api/v1/workspaces/:workspaceId/people', router: people },
      { path: '/api/v1/workspaces/:workspaceId/insights', router: insights },
    ],
  };
}
