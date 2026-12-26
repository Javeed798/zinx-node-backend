import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import { spendLinesQuery, spendQuery, type SpendAnalyticsService } from '../services/spend-analytics.service.js';
import { parse, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;

/** Spend cube (channel compliance, concentration, price harmonisation, sourcing savings) and its PO-line drill-through. */
export function mountSpendAnalyticsRoutes(r: Router, k: RouteKit, s: { spend: SpendAnalyticsService }): void {
  const { gate, actor, ws } = k;
  r.get('/spend-analytics', gate(S.spendAnalytics, R), async (req, res) => res.json(await s.spend.analyse(actor(req), ws(req), parse(spendQuery, req.query))));
  r.get('/spend-analytics/lines', gate(S.spendAnalytics, R), async (req, res) => res.json(await s.spend.lines(actor(req), ws(req), parse(spendLinesQuery, req.query))));
}
