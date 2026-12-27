import { type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import type { ProcurementService } from '../services/procurement.service.js';
import { requisitionBody } from '../services/procurement.service.js';
import {
  acknowledgeBody,
  assetAuditBody,
  assetBody,
  assetCategoryBody,
  assetListQuery,
  assetPatch,
  type AssetService,
  assignBody,
  auditScanBody,
  capitalizeBody,
  disposalBody,
  incidentBody,
  incidentResolveBody,
  licenseBody,
  recoveryLineBody,
  returnBody,
  seatBody,
} from '../services/asset.service.js';
import { completeOrderBody, type MaintenanceService, meterBody, meterReadingBody, orderBody, partBody, planBody } from '../services/maintenance.service.js';
import { clientMeta, optionalReasonBody, pageQuery, parse, reasonBody, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

const resolveIncidentBody = incidentResolveBody.and(z.object({ createMaintenance: z.boolean().optional() }));
const completeDisposalBody = z.object({
  disposedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  proceeds: z.coerce.number().min(0).optional(),
  buyer: z.string().trim().max(200).nullable().optional(),
});
const maintenanceListQuery = pageQuery.extend({ assetId: z.string().uuid().optional(), open: z.enum(['true', 'false']).optional() });
const assetIdQuery = z.object({ assetId: z.string().uuid().optional() });

export function mountAssetRoutes(
  r: Router,
  k: RouteKit,
  s: { assets: AssetService; maintenance: MaintenanceService; procurement: ProcurementService },
): void {
  const { gate, actor, ws, id } = k;
  const { assets, maintenance, procurement } = s;
  const reason = (body: unknown) => parse(reasonBody, body).reason;

  // ---- employee self-service (scoped to the caller's own employee record inside the services)
  r.get('/me/resources', async (req, res) => res.json(await assets.myResources(actor(req), ws(req))));
  r.post('/me/requests', async (req, res) => res.status(201).json(await procurement.createRequisition(actor(req), ws(req), parse(requisitionBody, req.body), 'portal')));
  r.post('/me/requests/:id/submit', async (req, res) => res.json(await procurement.submit(actor(req), ws(req), id(req))));
  r.post('/me/assignments/:id/acknowledge', async (req, res) =>
    res.json(await assets.acknowledge(actor(req), ws(req), id(req), parse(acknowledgeBody, req.body), clientMeta(req))));
  r.post('/me/assignments/:id/return-request', async (req, res) =>
    res.json(await assets.requestReturn(actor(req), ws(req), id(req), parse(optionalReasonBody, req.body ?? {}).reason ?? null)));
  r.post('/me/incidents', async (req, res) => res.status(201).json(await assets.reportIncident(actor(req), ws(req), parse(incidentBody, req.body))));

  // ---- asset register
  r.get('/asset-categories', gate(S.assets, R), async (req, res) => res.json(await assets.categories(actor(req), ws(req))));
  r.post('/asset-categories', gate(S.assets, U), async (req, res) => res.status(201).json(await assets.saveCategory(actor(req), ws(req), null, parse(assetCategoryBody, req.body))));
  r.put('/asset-categories/:id', gate(S.assets, U), async (req, res) => res.json(await assets.saveCategory(actor(req), ws(req), id(req), parse(assetCategoryBody, req.body))));

  r.get('/assets/overview', gate(S.assets, R), async (req, res) => res.json(await assets.overview(actor(req), ws(req))));
  r.get('/assets/assignees', gate(S.assets, R), async (req, res) => res.json(await assets.assignees(actor(req), ws(req), parse(z.object({ q: z.string().trim().max(80).optional() }), req.query).q || undefined)));
  r.get('/assets', gate(S.assets, R), async (req, res) => res.json(await assets.list(actor(req), ws(req), parse(assetListQuery, req.query))));
  r.post('/assets', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.create(actor(req), ws(req), parse(assetBody, req.body))));
  r.post('/assets/capitalize', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.capitalize(actor(req), ws(req), parse(capitalizeBody, req.body))));
  r.get('/assets/:id', gate(S.assets, R), async (req, res) => res.json(await assets.get(actor(req), ws(req), id(req))));
  r.patch('/assets/:id', gate(S.assets, U), async (req, res) => res.json(await assets.update(actor(req), ws(req), id(req), parse(assetPatch, req.body))));
  r.post('/assets/:id/assign', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.assign(actor(req), ws(req), id(req), parse(assignBody, req.body))));
  r.post('/assets/:id/disposal', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.requestDisposal(actor(req), ws(req), id(req), parse(disposalBody, req.body))));
  r.post('/disposals/:id/complete', gate(S.assets, U), async (req, res) =>
    res.json(await assets.completeDisposal(actor(req), ws(req), id(req), parse(completeDisposalBody, req.body ?? {}))));

  r.post('/assignments/:id/return', gate(S.assets, W), async (req, res) => res.json(await assets.receiveReturn(actor(req), ws(req), id(req), parse(returnBody, req.body))));
  r.post('/assignments/:id/cancel', gate(S.assets, W), async (req, res) => res.json(await assets.cancelAssignment(actor(req), ws(req), id(req), reason(req.body))));
  r.get('/employees/:employeeId/holdings', gate(S.assets, R), async (req, res) => res.json(await assets.employeeHoldings(actor(req), ws(req), id(req, 'employeeId'))));

  r.get('/incidents', gate(S.assets, R), async (req, res) => res.json(await assets.listIncidents(actor(req), ws(req), parse(pageQuery, req.query).status)));
  r.post('/incidents', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.reportIncident(actor(req), ws(req), parse(incidentBody, req.body))));
  r.post('/incidents/:id/resolve', gate(S.assets, U), async (req, res) => res.json(await assets.resolveIncident(actor(req), ws(req), id(req), parse(resolveIncidentBody, req.body))));

  r.get('/recoveries', gate(S.assets, R), async (req, res) => res.json(await assets.recoveries(actor(req), ws(req), parse(pageQuery, req.query).status)));
  r.post('/recoveries/lines/:id', gate(S.assets, W), async (req, res) =>
    res.json(await assets.resolveRecoveryLine(actor(req), ws(req), id(req), parse(recoveryLineBody, req.body))));

  r.get('/asset-audits', gate(S.assets, R), async (req, res) => res.json(await assets.audits(actor(req), ws(req))));
  r.post('/asset-audits', gate(S.assets, W), async (req, res) => res.status(201).json(await assets.createAudit(actor(req), ws(req), parse(assetAuditBody, req.body))));
  r.get('/asset-audits/:id', gate(S.assets, R), async (req, res) => res.json(await assets.getAudit(actor(req), ws(req), id(req))));
  r.post('/asset-audits/:id/scan', gate(S.assets, W), async (req, res) => res.json(await assets.scanAudit(actor(req), ws(req), id(req), parse(auditScanBody, req.body))));
  r.post('/asset-audits/:id/complete', gate(S.assets, U), async (req, res) => res.json(await assets.completeAudit(actor(req), ws(req), id(req))));

  // ---- software licences
  r.get('/licenses', gate(S.licenses, R), async (req, res) =>
    res.json(
      await assets.licenses(actor(req), ws(req), {
        filter: typeof req.query.filter === 'string' ? req.query.filter : undefined,
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
      }),
    ),
  );
  r.post('/licenses', gate(S.licenses, W), async (req, res) => res.status(201).json(await assets.saveLicense(actor(req), ws(req), null, parse(licenseBody, req.body))));
  r.get('/licenses/:id', gate(S.licenses, R), async (req, res) => res.json(await assets.license(actor(req), ws(req), id(req))));
  r.put('/licenses/:id', gate(S.licenses, U), async (req, res) => res.json(await assets.saveLicense(actor(req), ws(req), id(req), parse(licenseBody, req.body))));
  r.post('/licenses/:id/seats', gate(S.licenses, W), async (req, res) => res.status(201).json(await assets.assignSeat(actor(req), ws(req), id(req), parse(seatBody, req.body))));
  r.delete('/license-seats/:id', gate(S.licenses, W), async (req, res) => res.json(await assets.revokeSeat(actor(req), ws(req), id(req))));

  // ---- maintenance
  r.get('/maintenance-plans', gate(S.maintenance, R), async (req, res) => res.json(await maintenance.plans(actor(req), ws(req), parse(assetIdQuery, req.query).assetId)));
  r.post('/maintenance-plans', gate(S.maintenance, W), async (req, res) => res.status(201).json(await maintenance.savePlan(actor(req), ws(req), null, parse(planBody, req.body))));
  r.put('/maintenance-plans/:id', gate(S.maintenance, U), async (req, res) => res.json(await maintenance.savePlan(actor(req), ws(req), id(req), parse(planBody, req.body))));
  r.get('/maintenance', gate(S.maintenance, R), async (req, res) => {
    const q = parse(maintenanceListQuery, req.query);
    res.json(await maintenance.list(actor(req), ws(req), { ...q, open: q.open === undefined ? undefined : q.open === 'true' }));
  });
  r.post('/maintenance', gate(S.maintenance, W), async (req, res) => res.status(201).json(await maintenance.create(actor(req), ws(req), parse(orderBody, req.body))));
  r.get('/maintenance/:id', gate(S.maintenance, R), async (req, res) => res.json(await maintenance.get(actor(req), ws(req), id(req))));
  r.post('/maintenance/:id/start', gate(S.maintenance, W), async (req, res) => res.json(await maintenance.start(actor(req), ws(req), id(req))));
  r.post('/maintenance/:id/hold', gate(S.maintenance, W), async (req, res) => res.json(await maintenance.hold(actor(req), ws(req), id(req), reason(req.body))));
  r.post('/maintenance/:id/parts', gate(S.maintenance, W), async (req, res) => res.json(await maintenance.issuePart(actor(req), ws(req), id(req), parse(partBody, req.body))));
  r.post('/maintenance/:id/complete', gate(S.maintenance, W), async (req, res) => res.json(await maintenance.complete(actor(req), ws(req), id(req), parse(completeOrderBody, req.body))));
  r.post('/maintenance/:id/cancel', gate(S.maintenance, W), async (req, res) => res.json(await maintenance.cancel(actor(req), ws(req), id(req), reason(req.body))));

  r.get('/meters', gate(S.maintenance, R), async (req, res) => res.json(await maintenance.meters(actor(req), ws(req), parse(assetIdQuery, req.query).assetId)));
  r.post('/meters', gate(S.maintenance, W), async (req, res) => res.status(201).json(await maintenance.saveMeter(actor(req), ws(req), null, parse(meterBody, req.body))));
  r.put('/meters/:id', gate(S.maintenance, U), async (req, res) => res.json(await maintenance.saveMeter(actor(req), ws(req), id(req), parse(meterBody, req.body))));
  r.get('/meters/:id/readings', gate(S.maintenance, R), async (req, res) => res.json(await maintenance.meterReadings(actor(req), ws(req), id(req))));
  r.post('/meters/:id/readings', gate(S.maintenance, W), async (req, res) => res.status(201).json(await maintenance.recordReading(actor(req), ws(req), id(req), parse(meterReadingBody, req.body))));
}
