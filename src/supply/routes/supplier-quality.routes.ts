import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  carBody,
  carCancelBody,
  carListQuery,
  carResponseBody,
  carReviewBody,
  carVerifyBody,
  dashboardQuery,
  raiseNcrBody,
  type SupplierQualityService,
} from '../services/supplier-quality.service.js';
import { parse, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

/** Supplier scorecards, non-conformances raised from receiving, and supplier corrective action requests. */
export function mountSupplierQualityRoutes(r: Router, k: RouteKit, s: { quality: SupplierQualityService }): void {
  const { gate, actor, ws, id } = k;
  const { quality } = s;

  r.get('/supplier-quality', gate(S.supplierQuality, R), async (req, res) => res.json(await quality.dashboard(actor(req), ws(req), parse(dashboardQuery, req.query))));
  r.post('/inspections/:id/ncrs', gate(S.supplierQuality, W), async (req, res) =>
    res.status(201).json(await quality.raiseFromInspection(actor(req), ws(req), id(req), parse(raiseNcrBody, req.body ?? {}))));

  r.get('/supplier-cars', gate(S.supplierQuality, R), async (req, res) => res.json(await quality.cars(actor(req), ws(req), parse(carListQuery, req.query))));
  r.post('/supplier-cars', gate(S.supplierQuality, W), async (req, res) => res.status(201).json(await quality.createCar(actor(req), ws(req), parse(carBody, req.body))));
  r.get('/supplier-cars/:id', gate(S.supplierQuality, R), async (req, res) => res.json(await quality.car(actor(req), ws(req), id(req))));
  r.post('/supplier-cars/:id/respond', gate(S.supplierQuality, W), async (req, res) =>
    res.json(await quality.respond(actor(req), ws(req), id(req), parse(carResponseBody, req.body))));
  r.post('/supplier-cars/:id/review', gate(S.supplierQuality, U), async (req, res) =>
    res.json(await quality.review(actor(req), ws(req), id(req), parse(carReviewBody, req.body))));
  r.post('/supplier-cars/:id/verify', gate(S.supplierQuality, U), async (req, res) =>
    res.json(await quality.verify(actor(req), ws(req), id(req), parse(carVerifyBody, req.body))));
  r.post('/supplier-cars/:id/cancel', gate(S.supplierQuality, U), async (req, res) =>
    res.json(await quality.cancelCar(actor(req), ws(req), id(req), parse(carCancelBody, req.body).reason)));
}
