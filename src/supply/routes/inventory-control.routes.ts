import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import { accuracyQuery, type CycleCountService, dueQuery, programBody, programPatch } from '../services/cycle-count.service.js';
import { type InternalReplenishmentService, replRuleBody, replRulePatch, replRuleQuery, replRunBody } from '../services/internal-replenishment.service.js';
import { buildBody, buildQuery, kitBody, kitPatch, kitQuery, type KitService } from '../services/kit.service.js';
import { type PutawayService, putawayRuleBody, putawayRulePatch, putawayRuleQuery, suggestQuery, utilizationQuery } from '../services/putaway.service.js';
import { expiryQuery, healthQuery, movementHealthQuery, stockCardQuery, type StockInsightService, valuationQuery } from '../services/stock-insight.service.js';
import { convertQuery, matrixBody, type UnitVariantService, variantPatch } from '../services/unit-variant.service.js';
import { parse, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const D = AccessLevel.DELETE;

export type InventoryControlServices = {
  insight: StockInsightService;
  cycles: CycleCountService;
  putaway: PutawayService;
  replenishment: InternalReplenishmentService;
  units: UnitVariantService;
  kits: KitService;
};

/** Stock card & valuation, stock health, cycle counting, putaway rules, internal min/max, units & variants, kitting. */
export function mountInventoryControlRoutes(r: Router, k: RouteKit, s: InventoryControlServices): void {
  const { gate, actor, ws, id } = k;

  r.get('/stock-card', gate(S.stockCard, R), async (req, res) => res.json(await s.insight.stockCard(actor(req), ws(req), parse(stockCardQuery, req.query))));
  r.get('/valuation', gate(S.valuation, R), async (req, res) => res.json(await s.insight.valuation(actor(req), ws(req), parse(valuationQuery, req.query))));
  r.get('/stock-health/aging', gate(S.stockHealth, R), async (req, res) => res.json(await s.insight.aging(actor(req), ws(req), parse(healthQuery, req.query))));
  r.get('/stock-health/expiry', gate(S.stockHealth, R), async (req, res) => res.json(await s.insight.expiry(actor(req), ws(req), parse(expiryQuery, req.query))));
  r.get('/stock-health/movement', gate(S.stockHealth, R), async (req, res) =>
    res.json(await s.insight.movement(actor(req), ws(req), parse(movementHealthQuery, req.query))));

  r.get('/cycle-programs', gate(S.cycleCounting, R), async (req, res) => res.json(await s.cycles.list(actor(req), ws(req))));
  r.post('/cycle-programs', gate(S.cycleCounting, W), async (req, res) => res.status(201).json(await s.cycles.create(actor(req), ws(req), parse(programBody, req.body))));
  r.patch('/cycle-programs/:id', gate(S.cycleCounting, U), async (req, res) => res.json(await s.cycles.update(actor(req), ws(req), id(req), parse(programPatch, req.body))));
  r.get('/cycle-programs/:id/due', gate(S.cycleCounting, R), async (req, res) => res.json(await s.cycles.due(actor(req), ws(req), id(req), parse(dueQuery, req.query))));
  r.post('/cycle-programs/:id/run', gate(S.cycleCounting, W), async (req, res) => res.status(201).json(await s.cycles.run(actor(req), ws(req), id(req))));
  r.get('/cycle-programs/:id/accuracy', gate(S.cycleCounting, R), async (req, res) =>
    res.json(await s.cycles.accuracy(actor(req), ws(req), id(req), parse(accuracyQuery, req.query))));

  r.get('/putaway-rules', gate(S.putawayRules, R), async (req, res) => res.json(await s.putaway.rules(actor(req), ws(req), parse(putawayRuleQuery, req.query))));
  r.post('/putaway-rules', gate(S.putawayRules, W), async (req, res) => res.status(201).json(await s.putaway.create(actor(req), ws(req), parse(putawayRuleBody, req.body))));
  r.patch('/putaway-rules/:id', gate(S.putawayRules, U), async (req, res) => res.json(await s.putaway.update(actor(req), ws(req), id(req), parse(putawayRulePatch, req.body))));
  r.delete('/putaway-rules/:id', gate(S.putawayRules, D), async (req, res) => res.json(await s.putaway.remove(actor(req), ws(req), id(req))));
  r.get('/putaway-suggestions', gate(S.putawayRules, R), async (req, res) => res.json(await s.putaway.suggest(actor(req), ws(req), parse(suggestQuery, req.query))));
  r.get('/bin-utilization', gate(S.putawayRules, R), async (req, res) => res.json(await s.putaway.utilization(actor(req), ws(req), parse(utilizationQuery, req.query))));

  r.get('/internal-replenishment', gate(S.internalReplenishment, R), async (req, res) =>
    res.json(await s.replenishment.rules(actor(req), ws(req), parse(replRuleQuery, req.query))));
  r.post('/internal-replenishment', gate(S.internalReplenishment, W), async (req, res) =>
    res.status(201).json(await s.replenishment.create(actor(req), ws(req), parse(replRuleBody, req.body))));
  r.patch('/internal-replenishment/:id', gate(S.internalReplenishment, U), async (req, res) =>
    res.json(await s.replenishment.update(actor(req), ws(req), id(req), parse(replRulePatch, req.body))));
  r.delete('/internal-replenishment/:id', gate(S.internalReplenishment, D), async (req, res) => res.json(await s.replenishment.remove(actor(req), ws(req), id(req))));
  r.post('/internal-replenishment/run', gate(S.internalReplenishment, W), async (req, res) =>
    res.json(await s.replenishment.run(actor(req), ws(req), parse(replRunBody, req.body ?? {}))));

  r.get('/items/:id/units', gate(S.unitsVariants, R), async (req, res) => res.json(await s.units.units(actor(req), ws(req), id(req))));
  r.get('/uom-convert', gate(S.unitsVariants, R), async (req, res) => res.json(await s.units.convert(actor(req), ws(req), parse(convertQuery, req.query))));
  r.delete('/uom-conversions/:id', gate(S.unitsVariants, U), async (req, res) => res.json(await s.units.removeConversion(actor(req), ws(req), id(req))));
  r.get('/items/:id/variants', gate(S.unitsVariants, R), async (req, res) => res.json(await s.units.variants(actor(req), ws(req), id(req))));
  r.post('/items/:id/variant-matrix', gate(S.unitsVariants, U), async (req, res) =>
    res.json(await s.units.generateMatrix(actor(req), ws(req), id(req), parse(matrixBody, req.body))));
  r.patch('/variants/:id', gate(S.unitsVariants, U), async (req, res) => res.json(await s.units.updateVariant(actor(req), ws(req), id(req), parse(variantPatch, req.body))));

  r.get('/kits', gate(S.kits, R), async (req, res) => res.json(await s.kits.list(actor(req), ws(req), parse(kitQuery, req.query))));
  r.post('/kits', gate(S.kits, W), async (req, res) => res.status(201).json(await s.kits.create(actor(req), ws(req), parse(kitBody, req.body))));
  r.get('/kits/:id', gate(S.kits, R), async (req, res) => res.json(await s.kits.get(actor(req), ws(req), id(req))));
  r.patch('/kits/:id', gate(S.kits, U), async (req, res) => res.json(await s.kits.update(actor(req), ws(req), id(req), parse(kitPatch, req.body))));
  r.get('/kit-builds', gate(S.kits, R), async (req, res) => res.json(await s.kits.builds(actor(req), ws(req), parse(buildQuery, req.query))));
  r.post('/kit-builds', gate(S.kits, U), async (req, res) => res.status(201).json(await s.kits.build(actor(req), ws(req), parse(buildBody, req.body))));
}
