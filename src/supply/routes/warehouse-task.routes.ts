import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  assignBody,
  binRuleBody,
  binRulePatch,
  binRuleQuery,
  cancelBody,
  completeBody,
  generateBody,
  moveTaskBody,
  nextBody,
  operatorsQuery,
  summaryQuery,
  taskListQuery,
  type WarehouseTaskService,
  zoneOperatorsBody,
  zonesQuery,
} from '../services/warehouse-task.service.js';
import { parse, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

/** Warehouse work queue (putaway, pick-face replenishment, moves), zone operators and pick-face rules. */
export function mountWarehouseTaskRoutes(r: Router, k: RouteKit, s: { tasks: WarehouseTaskService }): void {
  const { gate, actor, ws, id } = k;
  const { tasks } = s;

  r.get('/warehouse-tasks', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.list(actor(req), ws(req), parse(taskListQuery, req.query))));
  r.get('/warehouse-tasks/summary', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.summary(actor(req), ws(req), parse(summaryQuery, req.query))));
  r.get('/warehouse-tasks/operators', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.operators(actor(req), ws(req), parse(operatorsQuery, req.query))));
  r.post('/warehouse-tasks', gate(S.warehouseTasks, U), async (req, res) => res.status(201).json(await tasks.createMove(actor(req), ws(req), parse(moveTaskBody, req.body))));
  r.post('/warehouse-tasks/generate', gate(S.warehouseTasks, U), async (req, res) => res.json(await tasks.generate(actor(req), ws(req), parse(generateBody, req.body))));
  r.post('/warehouse-tasks/next', gate(S.warehouseTasks, W), async (req, res) => res.json(await tasks.next(actor(req), ws(req), parse(nextBody, req.body))));
  r.get('/warehouse-tasks/:id', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.get(actor(req), ws(req), id(req))));
  r.post('/warehouse-tasks/:id/claim', gate(S.warehouseTasks, W), async (req, res) => res.json(await tasks.claim(actor(req), ws(req), id(req))));
  r.post('/warehouse-tasks/:id/release', gate(S.warehouseTasks, W), async (req, res) => res.json(await tasks.release(actor(req), ws(req), id(req))));
  r.post('/warehouse-tasks/:id/start', gate(S.warehouseTasks, W), async (req, res) => res.json(await tasks.start(actor(req), ws(req), id(req))));
  r.post('/warehouse-tasks/:id/complete', gate(S.warehouseTasks, W), async (req, res) =>
    res.json(await tasks.complete(actor(req), ws(req), id(req), parse(completeBody, req.body))));
  r.post('/warehouse-tasks/:id/assign', gate(S.warehouseTasks, U), async (req, res) =>
    res.json(await tasks.assign(actor(req), ws(req), id(req), parse(assignBody, req.body))));
  r.post('/warehouse-tasks/:id/cancel', gate(S.warehouseTasks, U), async (req, res) =>
    res.json(await tasks.cancel(actor(req), ws(req), id(req), parse(cancelBody, req.body))));

  r.get('/warehouse-zones', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.zones(actor(req), ws(req), parse(zonesQuery, req.query))));
  r.put('/warehouse-zones/:id/operators', gate(S.warehouseTasks, U), async (req, res) =>
    res.json(await tasks.setZoneOperators(actor(req), ws(req), id(req), parse(zoneOperatorsBody, req.body))));

  r.get('/bin-replenishment-rules', gate(S.warehouseTasks, R), async (req, res) => res.json(await tasks.binRules(actor(req), ws(req), parse(binRuleQuery, req.query))));
  r.post('/bin-replenishment-rules', gate(S.warehouseTasks, U), async (req, res) =>
    res.status(201).json(await tasks.createBinRule(actor(req), ws(req), parse(binRuleBody, req.body))));
  r.patch('/bin-replenishment-rules/:id', gate(S.warehouseTasks, U), async (req, res) =>
    res.json(await tasks.updateBinRule(actor(req), ws(req), id(req), parse(binRulePatch, req.body))));
  r.delete('/bin-replenishment-rules/:id', gate(S.warehouseTasks, U), async (req, res) => res.json(await tasks.removeBinRule(actor(req), ws(req), id(req))));
}
