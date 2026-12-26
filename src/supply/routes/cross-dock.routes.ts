import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import { crossDockFlowQuery, crossDockPlanBody, type CrossDockService, crossDockSettingsBody, crossDockWarehouseQuery } from '../services/cross-dock.service.js';
import { parse, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const U = AccessLevel.UPDATE;

/** Cross-docking: per-warehouse settings, live opportunities, planning, and the cross-dock flows. */
export function mountCrossDockRoutes(r: Router, k: RouteKit, s: { crossDock: CrossDockService }): void {
  const { gate, actor, ws, id } = k;
  const { crossDock } = s;

  r.get('/cross-dock/settings', gate(S.crossDock, R), async (req, res) => res.json(await crossDock.settings(actor(req), ws(req), parse(crossDockWarehouseQuery, req.query))));
  r.put('/cross-dock/settings/:id', gate(S.crossDock, U), async (req, res) =>
    res.json(await crossDock.saveSettings(actor(req), ws(req), id(req), parse(crossDockSettingsBody, req.body))));
  r.get('/cross-dock/opportunities', gate(S.crossDock, R), async (req, res) =>
    res.json(await crossDock.opportunities(actor(req), ws(req), parse(crossDockWarehouseQuery, req.query))));
  r.post('/cross-dock/plan', gate(S.crossDock, U), async (req, res) => res.json(await crossDock.plan(actor(req), ws(req), parse(crossDockPlanBody, req.body))));
  r.get('/cross-dock/flows', gate(S.crossDock, R), async (req, res) => res.json(await crossDock.flows(actor(req), ws(req), parse(crossDockFlowQuery, req.query))));
}
