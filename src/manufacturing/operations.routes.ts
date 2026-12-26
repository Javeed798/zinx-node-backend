import type { Router } from 'express';

import { AccessLevel } from '../rbac/access-level.js';
import { parse, type RouteKit } from '../supply/routes/kit.js';
import { MFG_SLUGS as M } from './common.js';
import { applyCostBody, type ChangeService, ecoBody, ecoPatch, ecoQuery, implementBody, rollupQuery } from './services/change.service.js';
import { type InsightsService, lotQuery, oeeQuery, traceQuery } from './services/insights.service.js';
import {
  actionBody, checkQuery, dispositionBody, manualCheckBody, ncrBody, ncrPatch, ncrQuery, planBody, planPatch, planQuery, type QualityService, recordBody,
} from './services/quality.service.js';
import { moveBody, scheduleQuery, scheduleRunBody, type SchedulingService } from './services/scheduling.service.js';
import {
  downtimeEndBody, downtimeQuery, downtimeStartBody, reasonBody, reasonPatch, reasonQuery, type ShopFloorService, startBody, stopBody, terminalQuery,
} from './services/shop-floor.service.js';
import { receiveBody, subcontractBody, subcontractQuery, type SubcontractService } from './services/subcontract.service.js';

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

export type OperationsServices = {
  shopFloor: ShopFloorService;
  scheduling: SchedulingService;
  quality: QualityService;
  change: ChangeService;
  subcontract: SubcontractService;
  insights: InsightsService;
};

/** Shop floor, scheduling, quality, engineering change, subcontracting and performance routes. */
export function mountOperationsRoutes(r: Router, kit: RouteKit, s: OperationsServices): void {
  const { gate, actor, ws, id } = kit;

  // ---- shop floor
  r.get('/shop-floor', gate(M.shopFloor, R), async (req, res) => res.json(await s.shopFloor.terminal(actor(req), ws(req), parse(terminalQuery, req.query))));
  r.post('/shop-floor/operations/:id/start', gate(M.shopFloor, W), async (req, res) =>
    res.status(201).json(await s.shopFloor.start(actor(req), ws(req), id(req), parse(startBody, req.body ?? {}))));
  r.post('/shop-floor/logs/:id/stop', gate(M.shopFloor, W), async (req, res) =>
    res.json(await s.shopFloor.stop(actor(req), ws(req), id(req), parse(stopBody, req.body ?? {}))));
  r.get('/orders/:id/logs', gate(M.orders, R), async (req, res) => res.json(await s.shopFloor.logsForOrder(actor(req), ws(req), id(req))));
  r.get('/orders/:id/quality', gate(M.orders, R), async (req, res) => res.json(await s.quality.orderQuality(actor(req), ws(req), id(req))));

  r.get('/downtime', gate(M.downtime, R), async (req, res) => res.json(await s.shopFloor.downtime(actor(req), ws(req), parse(downtimeQuery, req.query))));
  r.post('/downtime', gate(M.shopFloor, W), async (req, res) =>
    res.status(201).json(await s.shopFloor.startDowntime(actor(req), ws(req), parse(downtimeStartBody, req.body))));
  r.post('/downtime/:id/end', gate(M.shopFloor, W), async (req, res) =>
    res.json(await s.shopFloor.endDowntime(actor(req), ws(req), id(req), parse(downtimeEndBody, req.body ?? {}))));

  r.get('/reason-codes', gate(M.shopFloor, R), async (req, res) => res.json(await s.shopFloor.reasons(actor(req), ws(req), parse(reasonQuery, req.query))));
  r.post('/reason-codes', gate(M.reasonCodes, W), async (req, res) =>
    res.status(201).json(await s.shopFloor.createReason(actor(req), ws(req), parse(reasonBody, req.body))));
  r.patch('/reason-codes/:id', gate(M.reasonCodes, U), async (req, res) =>
    res.json(await s.shopFloor.updateReason(actor(req), ws(req), id(req), parse(reasonPatch, req.body))));

  // ---- scheduling & capacity
  r.get('/schedule', gate(M.schedule, R), async (req, res) => res.json(await s.scheduling.schedule(actor(req), ws(req), parse(scheduleQuery, req.query))));
  r.post('/schedule/run', gate(M.schedule, U), async (req, res) => res.json(await s.scheduling.run(actor(req), ws(req), parse(scheduleRunBody, req.body ?? {}))));
  r.post('/schedule/clear', gate(M.schedule, U), async (req, res) => res.json(await s.scheduling.clear(actor(req), ws(req))));
  r.post('/schedule/operations/:id', gate(M.schedule, U), async (req, res) =>
    res.json(await s.scheduling.move(actor(req), ws(req), id(req), parse(moveBody, req.body))));
  r.get('/capacity', gate(M.capacity, R), async (req, res) => res.json(await s.scheduling.capacity(actor(req), ws(req), parse(scheduleQuery, req.query))));

  // ---- quality
  r.get('/inspection-plans', gate(M.inspectionPlans, R), async (req, res) => res.json(await s.quality.plans(actor(req), ws(req), parse(planQuery, req.query))));
  r.post('/inspection-plans', gate(M.inspectionPlans, W), async (req, res) =>
    res.status(201).json(await s.quality.createPlan(actor(req), ws(req), parse(planBody, req.body))));
  r.get('/inspection-plans/:id', gate(M.inspectionPlans, R), async (req, res) => res.json(await s.quality.plan(actor(req), ws(req), id(req))));
  r.patch('/inspection-plans/:id', gate(M.inspectionPlans, U), async (req, res) =>
    res.json(await s.quality.updatePlan(actor(req), ws(req), id(req), parse(planPatch, req.body))));

  r.get('/quality-checks', gate(M.qualityChecks, R), async (req, res) => res.json(await s.quality.checks(actor(req), ws(req), parse(checkQuery, req.query))));
  r.post('/quality-checks', gate(M.qualityChecks, W), async (req, res) =>
    res.status(201).json(await s.quality.createManualCheck(actor(req), ws(req), parse(manualCheckBody, req.body))));
  r.get('/quality-checks/:id', gate(M.qualityChecks, R), async (req, res) => res.json(await s.quality.check(actor(req), ws(req), id(req))));
  r.post('/quality-checks/:id/record', gate(M.qualityChecks, W), async (req, res) =>
    res.json(await s.quality.record(actor(req), ws(req), id(req), parse(recordBody, req.body))));
  r.post('/quality-checks/:id/cancel', gate(M.qualityChecks, U), async (req, res) => res.json(await s.quality.cancelCheck(actor(req), ws(req), id(req))));

  r.get('/ncrs', gate(M.ncr, R), async (req, res) => res.json(await s.quality.ncrs(actor(req), ws(req), parse(ncrQuery, req.query))));
  r.post('/ncrs', gate(M.ncr, W), async (req, res) => res.status(201).json(await s.quality.createNcr(actor(req), ws(req), parse(ncrBody, req.body))));
  r.get('/ncrs/:id', gate(M.ncr, R), async (req, res) => res.json(await s.quality.ncr(actor(req), ws(req), id(req))));
  r.patch('/ncrs/:id', gate(M.ncr, W), async (req, res) => res.json(await s.quality.updateNcr(actor(req), ws(req), id(req), parse(ncrPatch, req.body))));
  r.post('/ncrs/:id/actions', gate(M.ncr, W), async (req, res) =>
    res.status(201).json(await s.quality.addAction(actor(req), ws(req), id(req), parse(actionBody, req.body))));
  r.post('/ncrs/:id/actions/:actionId/done', gate(M.ncr, W), async (req, res) =>
    res.json(await s.quality.completeAction(actor(req), ws(req), id(req), id(req, 'actionId'))));
  r.post('/ncrs/:id/disposition', gate(M.ncr, U), async (req, res) =>
    res.json(await s.quality.dispose(actor(req), ws(req), id(req), parse(dispositionBody, req.body))));
  r.post('/ncrs/:id/close', gate(M.ncr, U), async (req, res) => res.json(await s.quality.closeNcr(actor(req), ws(req), id(req))));
  r.post('/ncrs/:id/cancel', gate(M.ncr, U), async (req, res) => res.json(await s.quality.cancelNcr(actor(req), ws(req), id(req))));

  // ---- engineering change & costing
  r.get('/change-orders', gate(M.changeOrders, R), async (req, res) => res.json(await s.change.list(actor(req), ws(req), parse(ecoQuery, req.query))));
  r.post('/change-orders', gate(M.changeOrders, W), async (req, res) =>
    res.status(201).json(await s.change.create(actor(req), ws(req), parse(ecoBody, req.body))));
  r.get('/change-orders/:id', gate(M.changeOrders, R), async (req, res) => res.json(await s.change.get(actor(req), ws(req), id(req))));
  r.patch('/change-orders/:id', gate(M.changeOrders, W), async (req, res) =>
    res.json(await s.change.update(actor(req), ws(req), id(req), parse(ecoPatch, req.body))));
  r.post('/change-orders/:id/submit', gate(M.changeOrders, W), async (req, res) => res.json(await s.change.submit(actor(req), ws(req), id(req))));
  r.post('/change-orders/:id/implement', gate(M.changeOrders, U), async (req, res) =>
    res.json(await s.change.implement(actor(req), ws(req), id(req), parse(implementBody, req.body ?? {}))));
  r.post('/change-orders/:id/cancel', gate(M.changeOrders, W), async (req, res) => res.json(await s.change.cancel(actor(req), ws(req), id(req))));

  r.get('/costing', gate(M.costing, R), async (req, res) => res.json(await s.change.rollup(actor(req), ws(req), parse(rollupQuery, req.query))));
  r.post('/costing/apply', gate(M.costing, U), async (req, res) => res.json(await s.change.applyStandardCost(actor(req), ws(req), parse(applyCostBody, req.body))));
  r.get('/items/:id/where-used', gate(M.costing, R), async (req, res) => res.json(await s.change.whereUsed(actor(req), ws(req), id(req))));

  // ---- subcontracting
  r.get('/subcontracts', gate(M.subcontracting, R), async (req, res) => res.json(await s.subcontract.list(actor(req), ws(req), parse(subcontractQuery, req.query))));
  r.post('/subcontracts', gate(M.subcontracting, W), async (req, res) =>
    res.status(201).json(await s.subcontract.create(actor(req), ws(req), parse(subcontractBody, req.body))));
  r.get('/subcontracts/:id', gate(M.subcontracting, R), async (req, res) => res.json(await s.subcontract.get(actor(req), ws(req), id(req))));
  r.post('/subcontracts/:id/send', gate(M.subcontracting, W), async (req, res) => res.json(await s.subcontract.send(actor(req), ws(req), id(req))));
  r.post('/subcontracts/:id/receive', gate(M.subcontracting, W), async (req, res) =>
    res.json(await s.subcontract.receive(actor(req), ws(req), id(req), parse(receiveBody, req.body))));
  r.post('/subcontracts/:id/cancel', gate(M.subcontracting, W), async (req, res) => res.json(await s.subcontract.cancel(actor(req), ws(req), id(req))));

  // ---- insights
  r.get('/oee', gate(M.oee, R), async (req, res) => res.json(await s.insights.oee(actor(req), ws(req), parse(oeeQuery, req.query))));
  r.get('/lots', gate(M.traceability, R), async (req, res) => res.json(await s.insights.lots(actor(req), ws(req), parse(lotQuery, req.query))));
  r.get('/trace', gate(M.traceability, R), async (req, res) => res.json(await s.insights.trace(actor(req), ws(req), parse(traceQuery, req.query))));
}
