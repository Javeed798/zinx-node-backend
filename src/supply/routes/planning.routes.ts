import { type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  landedCostBody,
  landedCostPatch,
  landedCostQuery,
  type LogisticsService,
  receiveShipmentBody,
  shipmentBody,
  shipmentEventBody,
  shipmentQuery,
} from '../services/logistics.service.js';
import { applyBody, type PlanningService, profileBody, releasePlanBody, resultQuery, runBody } from '../services/planning.service.js';
import {
  agreementBody,
  agreementPatch,
  agreementQuery,
  offersQuery,
  priceLinesBody,
  priceListBody,
  priceListPatch,
  priceListQuery,
  releaseBody,
  type SourcingService,
} from '../services/sourcing.service.js';
import { pageQuery, parse, reasonBody, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const runRef = z.union([z.literal('latest'), z.string().uuid()]);

/** Planning (forecast, replenishment, ABC/XYZ), strategic sourcing (price lists, agreements) and inbound logistics (ASNs, landed costs). */
export function mountPlanningRoutes(r: Router, k: RouteKit, s: { planning: PlanningService; sourcing: SourcingService; logistics: LogisticsService }): void {
  const { gate, actor, ws, id } = k;
  const { planning, sourcing, logistics } = s;
  const reason = (body: unknown) => parse(reasonBody, body).reason;
  const run = (req: Parameters<typeof id>[0]) => parse(runRef, req.params.runId);

  // ---- planning
  r.get('/planning/profiles', gate(S.replenishment, R), async (req, res) => res.json(await planning.profiles(actor(req), ws(req), parse(pageQuery, req.query))));
  r.put('/planning/profiles', gate(S.replenishment, U), async (req, res) => res.json(await planning.saveProfiles(actor(req), ws(req), parse(profileBody, req.body))));
  r.get('/planning/runs', gate(S.forecast, R), async (req, res) => res.json(await planning.runs(actor(req), ws(req), parse(pageQuery, req.query))));
  r.post('/planning/runs', gate(S.replenishment, W), async (req, res) => res.status(201).json(await planning.run(actor(req), ws(req), parse(runBody, req.body ?? {}))));
  r.get('/planning/runs/:runId', gate(S.forecast, R), async (req, res) => res.json(await planning.results(actor(req), ws(req), run(req), parse(resultQuery, req.query))));
  r.get('/planning/runs/:runId/analysis', gate(S.inventoryAnalysis, R), async (req, res) => res.json(await planning.analysis(actor(req), ws(req), run(req))));
  r.post('/planning/runs/:runId/apply', gate(S.replenishment, U), async (req, res) =>
    res.json(await planning.apply(actor(req), ws(req), parse(z.string().uuid(), req.params.runId), parse(applyBody, req.body))));
  r.post('/planning/runs/:runId/release', gate(S.replenishment, W), async (req, res) =>
    res.status(201).json(await planning.release(actor(req), ws(req), parse(z.string().uuid(), req.params.runId), parse(releasePlanBody, req.body))));

  // ---- price lists
  r.get('/price-lists', gate(S.priceLists, R), async (req, res) => res.json(await sourcing.priceLists(actor(req), ws(req), parse(priceListQuery, req.query))));
  r.post('/price-lists', gate(S.priceLists, W), async (req, res) => res.status(201).json(await sourcing.createPriceList(actor(req), ws(req), parse(priceListBody, req.body))));
  r.get('/price-lists/offers', gate(S.priceLists, R), async (req, res) => res.json(await sourcing.offers(actor(req), ws(req), parse(offersQuery, req.query))));
  r.get('/price-lists/:id', gate(S.priceLists, R), async (req, res) => res.json(await sourcing.priceList(actor(req), ws(req), id(req))));
  r.patch('/price-lists/:id', gate(S.priceLists, U), async (req, res) => res.json(await sourcing.updatePriceList(actor(req), ws(req), id(req), parse(priceListPatch, req.body))));
  r.put('/price-lists/:id/lines', gate(S.priceLists, U), async (req, res) =>
    res.json(await sourcing.replacePriceLines(actor(req), ws(req), id(req), parse(priceLinesBody, req.body).lines)));
  r.post('/price-lists/:id/activate', gate(S.priceLists, U), async (req, res) => res.json(await sourcing.activatePriceList(actor(req), ws(req), id(req))));
  r.post('/price-lists/:id/archive', gate(S.priceLists, U), async (req, res) => res.json(await sourcing.archivePriceList(actor(req), ws(req), id(req))));

  // ---- blanket purchase agreements
  r.get('/agreements', gate(S.agreements, R), async (req, res) => res.json(await sourcing.agreements(actor(req), ws(req), parse(agreementQuery, req.query))));
  r.post('/agreements', gate(S.agreements, W), async (req, res) => res.status(201).json(await sourcing.createAgreement(actor(req), ws(req), parse(agreementBody, req.body))));
  r.get('/agreements/:id', gate(S.agreements, R), async (req, res) => res.json(await sourcing.agreement(actor(req), ws(req), id(req))));
  r.patch('/agreements/:id', gate(S.agreements, U), async (req, res) => res.json(await sourcing.updateAgreement(actor(req), ws(req), id(req), parse(agreementPatch, req.body))));
  r.post('/agreements/:id/submit', gate(S.agreements, W), async (req, res) => res.json(await sourcing.submit(actor(req), ws(req), id(req))));
  r.post('/agreements/:id/release', gate(S.agreements, W), async (req, res) => res.status(201).json(await sourcing.release(actor(req), ws(req), id(req), parse(releaseBody, req.body))));
  r.post('/agreements/:id/close', gate(S.agreements, U), async (req, res) => res.json(await sourcing.close(actor(req), ws(req), id(req), reason(req.body))));

  // ---- inbound shipments (ASN)
  r.get('/shipments', gate(S.shipments, R), async (req, res) => res.json(await logistics.shipments(actor(req), ws(req), parse(shipmentQuery, req.query))));
  r.get('/shipments/summary', gate(S.shipments, R), async (req, res) => res.json(await logistics.shipmentSummary(actor(req), ws(req))));
  r.get('/shipments/shippable/:poId', gate(S.shipments, R), async (req, res) =>
    res.json(await logistics.shippable(actor(req), ws(req), parse(z.string().uuid(), req.params.poId))));
  r.post('/shipments', gate(S.shipments, W), async (req, res) => res.status(201).json(await logistics.createShipment(actor(req), ws(req), parse(shipmentBody, req.body))));
  r.get('/shipments/:id', gate(S.shipments, R), async (req, res) => res.json(await logistics.shipment(actor(req), ws(req), id(req))));
  r.post('/shipments/:id/events', gate(S.shipments, W), async (req, res) => res.json(await logistics.addEvent(actor(req), ws(req), id(req), parse(shipmentEventBody, req.body))));
  r.post('/shipments/:id/receive', gate(S.shipments, W), async (req, res) =>
    res.status(201).json(await logistics.receive(actor(req), ws(req), id(req), parse(receiveShipmentBody, req.body ?? {}))));
  r.post('/shipments/:id/cancel', gate(S.shipments, U), async (req, res) => res.json(await logistics.cancel(actor(req), ws(req), id(req), reason(req.body))));

  // ---- landed costs
  r.get('/landed-costs', gate(S.landedCosts, R), async (req, res) => res.json(await logistics.landedCosts(actor(req), ws(req), parse(landedCostQuery, req.query))));
  r.get('/landed-costs/receipts', gate(S.landedCosts, R), async (req, res) =>
    res.json(await logistics.landedCostCandidates(actor(req), ws(req), parse(z.object({ q: z.string().trim().max(200).optional() }), req.query).q)));
  r.post('/landed-costs', gate(S.landedCosts, W), async (req, res) => res.status(201).json(await logistics.createLandedCost(actor(req), ws(req), parse(landedCostBody, req.body))));
  r.get('/landed-costs/:id', gate(S.landedCosts, R), async (req, res) => res.json(await logistics.landedCost(actor(req), ws(req), id(req))));
  r.patch('/landed-costs/:id', gate(S.landedCosts, U), async (req, res) => res.json(await logistics.updateLandedCost(actor(req), ws(req), id(req), parse(landedCostPatch, req.body))));
  r.post('/landed-costs/:id/post', gate(S.landedCosts, U), async (req, res) => res.json(await logistics.post(actor(req), ws(req), id(req))));
  r.post('/landed-costs/:id/cancel', gate(S.landedCosts, U), async (req, res) => res.json(await logistics.cancelLandedCost(actor(req), ws(req), id(req), reason(req.body))));
}
