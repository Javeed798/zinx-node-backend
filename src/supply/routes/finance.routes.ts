import { type Router } from 'express';
import { z } from 'zod';

import { AccessLevel } from '../../rbac/access-level.js';
import { SUPPLY_SLUGS } from '../common.js';
import {
  budgetAdjustBody,
  budgetBody,
  budgetPatch,
  budgetTransferBody,
  contractBody,
  contractPatch,
  contractRenewBody,
  type FinanceService,
  invoiceBody,
  paymentBody,
} from '../services/finance.service.js';
import { pageQuery, parse, reasonBody, type RouteKit } from './kit.js';

const S = SUPPLY_SLUGS;
const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;

const bool = z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true'));
const contractListQuery = pageQuery.extend({ vendorId: z.string().uuid().optional(), expiring: bool });
const budgetListQuery = z.object({
  status: z.string().trim().max(40).optional(),
  fiscalYear: z.coerce.number().int().min(2000).max(2200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
const budgetStatusBody = z.object({ status: z.enum(['active', 'frozen', 'closed']) });
const invoiceListQuery = pageQuery.extend({ matchStatus: z.string().trim().max(40).optional(), vendorId: z.string().uuid().optional(), overdue: bool });
const holdBody = z.object({ hold: z.boolean(), reason: z.string().trim().max(1000).nullable().optional() });
const paidBody = z.object({ reference: z.string().trim().max(200).nullable().optional() });
const paymentListQuery = pageQuery.extend({ vendorId: z.string().uuid().optional() });

export function mountFinanceRoutes(r: Router, k: RouteKit, s: { finance: FinanceService }): void {
  const { gate, actor, ws, id } = k;
  const { finance } = s;
  const reason = (body: unknown) => parse(reasonBody, body).reason;

  // ---- contracts
  r.get('/contracts', gate(S.contracts, R), async (req, res) => res.json(await finance.contracts(actor(req), ws(req), parse(contractListQuery, req.query))));
  r.post('/contracts', gate(S.contracts, W), async (req, res) => res.status(201).json(await finance.createContract(actor(req), ws(req), parse(contractBody, req.body))));
  r.get('/contracts/:id', gate(S.contracts, R), async (req, res) => res.json(await finance.contract(actor(req), ws(req), id(req))));
  r.patch('/contracts/:id', gate(S.contracts, U), async (req, res) => res.json(await finance.updateContract(actor(req), ws(req), id(req), parse(contractPatch, req.body))));
  r.post('/contracts/:id/submit', gate(S.contracts, W), async (req, res) => res.json(await finance.submitContract(actor(req), ws(req), id(req))));
  r.post('/contracts/:id/renew', gate(S.contracts, U), async (req, res) => res.status(201).json(await finance.renewContract(actor(req), ws(req), id(req), parse(contractRenewBody, req.body))));
  r.post('/contracts/:id/terminate', gate(S.contracts, U), async (req, res) => res.json(await finance.terminateContract(actor(req), ws(req), id(req), reason(req.body))));

  // ---- budgets
  r.get('/budgets', gate(S.budgets, R), async (req, res) => res.json(await finance.budgetList(actor(req), ws(req), parse(budgetListQuery, req.query))));
  r.post('/budgets', gate(S.budgets, U), async (req, res) => res.status(201).json(await finance.createBudget(actor(req), ws(req), parse(budgetBody, req.body))));
  r.get('/budgets/:id', gate(S.budgets, R), async (req, res) => res.json(await finance.budget(actor(req), ws(req), id(req))));
  r.patch('/budgets/:id', gate(S.budgets, U), async (req, res) => res.json(await finance.updateBudget(actor(req), ws(req), id(req), parse(budgetPatch, req.body))));
  r.post('/budgets/:id/status', gate(S.budgets, U), async (req, res) => res.json(await finance.setBudgetStatus(actor(req), ws(req), id(req), parse(budgetStatusBody, req.body).status)));
  r.post('/budgets/:id/adjust', gate(S.budgets, AccessLevel.ALL), async (req, res) => res.json(await finance.adjustBudget(actor(req), ws(req), id(req), parse(budgetAdjustBody, req.body))));
  r.post('/budgets/:id/transfer', gate(S.budgets, U), async (req, res) => res.json(await finance.transferBudget(actor(req), ws(req), id(req), parse(budgetTransferBody, req.body))));

  // ---- invoices & payments
  r.get('/invoices', gate(S.invoices, R), async (req, res) => res.json(await finance.invoices(actor(req), ws(req), parse(invoiceListQuery, req.query))));
  r.post('/invoices', gate(S.invoices, W), async (req, res) => res.status(201).json(await finance.createInvoice(actor(req), ws(req), parse(invoiceBody, req.body))));
  r.get('/invoices/:id', gate(S.invoices, R), async (req, res) => res.json(await finance.invoice(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/match', gate(S.invoices, W), async (req, res) => res.json(await finance.rematch(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/submit', gate(S.invoices, W), async (req, res) => res.json(await finance.submitInvoice(actor(req), ws(req), id(req))));
  r.post('/invoices/:id/override', gate(S.invoices, U), async (req, res) => res.json(await finance.overrideMatch(actor(req), ws(req), id(req), reason(req.body))));
  r.post('/invoices/:id/hold', gate(S.invoices, U), async (req, res) => {
    const body = parse(holdBody, req.body);
    res.json(await finance.holdInvoice(actor(req), ws(req), id(req), body.hold, body.reason ?? null));
  });
  r.post('/invoices/:id/cancel', gate(S.invoices, U), async (req, res) => res.json(await finance.cancelInvoice(actor(req), ws(req), id(req), reason(req.body))));
  r.post('/invoices/:id/payments', gate(S.invoices, U), async (req, res) => res.status(201).json(await finance.recordPayment(actor(req), ws(req), id(req), parse(paymentBody, req.body))));

  r.get('/payments', gate(S.invoices, R), async (req, res) => res.json(await finance.payments(actor(req), ws(req), parse(paymentListQuery, req.query))));
  r.post('/payments/:id/paid', gate(S.invoices, U), async (req, res) =>
    res.json(await finance.markPaymentPaid(actor(req), ws(req), id(req), parse(paidBody, req.body ?? {}).reference ?? null)));
  r.post('/payments/:id/reverse', gate(S.invoices, U), async (req, res) => res.json(await finance.reversePayment(actor(req), ws(req), id(req), reason(req.body))));
}

