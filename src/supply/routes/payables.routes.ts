import { type Router } from 'express';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  applyCreditBody,
  executeBody,
  type PayablesService,
  runBody,
  runItemPatch,
  runListQuery,
  unbilledQuery,
} from '../services/payables.service.js';
import { parse, reasonBody, type RouteKit, sendBuffer } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

/** Credit-note application, payment runs and the received-not-invoiced accrual view. */
export function mountPayablesRoutes(r: Router, k: RouteKit, s: { payables: PayablesService }): void {
  const { gate, actor, ws, id } = k;
  const { payables } = s;

  r.get('/invoices/:id/credits', gate(S.invoices, R), async (req, res) => res.json(await payables.credits(actor(req), ws(req), id(req))));
  r.post('/credit-applications', gate(S.invoices, U), async (req, res) =>
    res.status(201).json(await payables.applyCredit(actor(req), ws(req), parse(applyCreditBody, req.body))));
  r.post('/credit-applications/:id/reverse', gate(S.invoices, U), async (req, res) =>
    res.json(await payables.reverseCredit(actor(req), ws(req), id(req), parse(reasonBody, req.body).reason)));

  r.get('/payment-runs', gate(S.paymentRuns, R), async (req, res) => res.json(await payables.runs(actor(req), ws(req), parse(runListQuery, req.query))));
  r.post('/payment-runs', gate(S.paymentRuns, W), async (req, res) => res.status(201).json(await payables.createRun(actor(req), ws(req), parse(runBody, req.body))));
  r.get('/payment-runs/:id', gate(S.paymentRuns, R), async (req, res) => res.json(await payables.run(actor(req), ws(req), id(req))));
  r.patch('/payment-runs/:id/items/:itemId', gate(S.paymentRuns, W), async (req, res) =>
    res.json(await payables.updateItem(actor(req), ws(req), id(req), String(req.params.itemId), parse(runItemPatch, req.body))));
  r.post('/payment-runs/:id/execute', gate(S.paymentRuns, U), async (req, res) =>
    res.json(await payables.executeRun(actor(req), ws(req), id(req), parse(executeBody, req.body ?? {}))));
  r.post('/payment-runs/:id/cancel', gate(S.paymentRuns, W), async (req, res) => res.json(await payables.cancelRun(actor(req), ws(req), id(req))));
  r.get('/payment-runs/:id/bank-file', gate(S.paymentRuns, R), async (req, res) => {
    const file = await payables.bankFile(actor(req), ws(req), id(req));
    sendBuffer(res, file.csv, 'text/csv; charset=utf-8', file.fileName, false);
  });

  r.get('/unbilled', gate(S.unbilled, R), async (req, res) => res.json(await payables.unbilled(actor(req), ws(req), parse(unbilledQuery, req.query))));
}
