import { type RequestHandler, Router } from 'express';
import { z } from 'zod';

import type { ApprovalEngine } from '../approvals/engine.js';
import type { Logger } from '../common/logger.js';
import { FinanceAccess } from '../finance/access.js';
import { FINANCE_SLUGS as F } from '../finance/common.js';
import { accountBody, accountPatch, journalBody, journalListQuery, journalPatch, LedgerService, settingsPatch } from '../finance/services/ledger.service.js';
import {
  bankAccountBody, bankAccountPatch, BankingService, candidatesQuery, entryBody, excludeBody, matchBody, ruleBody, statementBody,
} from '../finance/services/banking.service.js';
import { BankFeedService, feedConnectBody, feedPatchBody } from '../finance/services/bank-feed.service.js';
import { CaptureService, confirmBillBody, expensePolicyBody } from '../finance/services/capture.service.js';
import { createUploadMiddleware } from '../files/upload-middleware.js';
import { CASH_FORECAST_SLUG, CashForecastService, forecastQuery } from '../finance/services/cash-forecast.service.js';
import { closeBody, CloseService, periodsQuery, reopenBody, taskBody, taskPatch } from '../finance/services/close.service.js';
import {
  consolidationQuery, convertQuery, entityPatch, GlobalFinanceService, intercompanyBody, intercompanyQuery, intercompanyReverseBody, rateBody,
  ratesImportBody, ratesQuery, revaluationBody, revaluationQuery,
} from '../finance/services/global.service.js';
import {
  adjustBody, cellsBody, compareQuery, forecastBody, PLAN_APPROVAL_DEFAULTS, PLAN_APPROVAL_TYPE, planBody, planPatch, plansQuery, PlanningService, spreadBody,
  varianceQuery,
} from '../finance/services/planning.service.js';
import { recurringBody, recurringPatch, RecurringService } from '../finance/services/recurring.service.js';
import {
  revCancelBody, revInvoiceQuery, revListQuery, revPreviewBody, revRunBody, RevenueService, revScheduleBody,
} from '../finance/services/revenue.service.js';
import { accountLedgerQuery, asOfQuery, cashFlowQuery, periodicQuery, rangeQuery, ReportsService, segmentQuery } from '../finance/services/reports.service.js';
import { classBody, classPatch, SegmentsService } from '../finance/services/segments.service.js';
import { SubledgerService, subledgerQuery } from '../finance/services/subledger.service.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { idempotency } from '../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import type { DataSource } from 'typeorm';

import { OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import {
  allocationBody, allocationRunBody, approvalDecisionBody, assetBody, assetDisposeBody, assetImpairBody,
  ControlService, controlSettingsPatch, creditBody, depRunBody, dunningBody, fluxNoteBody, fluxQuery, icMatchBody,
  leaseBody, leaseRunBody, provisionBody, recOpenBody, recPrepareBody, reportBody, scheduleBody, scheduleRunBody,
  taxCodeBody, taxNexusBody, taxReturnBody, taxSettingsPatch, yearEndBody,
} from '../finance/services/control.service.js';
import {
  AdvancedFinanceService, bookAdjustmentBody, bookQuery, cashApplyBody, cashReceiptBody, closePackQuery,
  deferredTaxBody, icNettingBody, withholdingBody,
} from '../finance/services/advanced.service.js';
import { ValidationError } from '../errors/validation-error.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import { PeopleAccess } from '../services/people/people-access.js';
import { parse, routeKit } from '../supply/routes/kit.js';

export type FinanceDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly requireAuth: RequireAuthMiddleware;
  readonly permissions: PermissionService;
  readonly logger: Logger;
  /** Gates every route behind the workspace having the Finance product enabled. */
  readonly requireProduct?: RequireWorkspaceProductFactory;
  readonly idempotent?: RequestHandler;
  /** Platform approval engine; budgets and forecasts are approved through it when present. */
  readonly approvals?: ApprovalEngine;
  /** TypeORM source for the finance control desks. ORM writes records; reporting stays on SQL. */
  readonly orm?: DataSource;
};

export type FinanceModule = {
  readonly mounts: readonly { path: string; router: Router }[];
  tick(): Promise<void>;
  start(): void;
  stop(): void;
};

const R = AccessLevel.READ;
const W = AccessLevel.WRITE;
const U = AccessLevel.UPDATE;
const D = AccessLevel.DELETE;
const TICK_MS = 5 * 60 * 1000;

const archivedQuery = z.object({ archived: z.enum(['true', 'false']).optional() });
const reverseBody = z.object({
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  memo: z.string().trim().max(1000).nullable().optional(),
});

/** `/api/v1/workspaces/:workspaceId/finance` — general ledger, subledger posting and financial statements. */
export function createFinanceModule(deps: FinanceDeps): FinanceModule {
  const access = new FinanceAccess(new PeopleAccess(deps.permissions), deps.sql);
  const ledger = new LedgerService(deps.sql, access);
  const subledgers = new SubledgerService(deps.sql, access, deps.logger);
  const reports = new ReportsService(deps.sql, access, subledgers);
  const close = new CloseService(deps.sql, access, subledgers);
  const banking = new BankingService(deps.sql, access);
  const feeds = new BankFeedService(deps.sql, access, banking);
  const captures = new CaptureService(deps.sql, access, new PeopleAccess(deps.permissions));
  const receiptUpload = createUploadMiddleware({
    maxBytes: 8 * 1024 * 1024,
    allowedMimes: new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain', 'text/csv', 'application/x-ofx', 'application/ofx']),
  });
  const feedUpload = createUploadMiddleware({
    maxBytes: 8 * 1024 * 1024,
    allowedMimes: new Set(['text/plain', 'text/csv', 'application/x-ofx', 'application/ofx', 'application/xml', 'text/xml', 'application/octet-stream']),
  });
  const recurring = new RecurringService(deps.sql, access, deps.logger);
  const segments = new SegmentsService(deps.sql, access);
  const revenue = new RevenueService(deps.sql, access, deps.logger);
  const { gate, actor, ws, id } = routeKit(deps.permit);

  const r = Router({ mergeParams: true });
  r.use(deps.requireAuth.handler);
  if (deps.requireProduct) r.use(deps.requireProduct.require('fin').handler);
  r.use(deps.idempotent ?? idempotency({ store: new PgIdempotencyStore(deps.sql), logger: deps.logger }));

  r.get('/dashboard', gate(F.dashboard, R), async (req, res) => res.json(await reports.dashboard(actor(req), ws(req))));
  r.post('/sync', gate(F.ledger, U), async (req, res) => res.json(await subledgers.syncNow(actor(req), ws(req))));

  // ---- chart of accounts
  r.get('/accounts', gate(F.accounts, R), async (req, res) =>
    res.json(await ledger.accounts(actor(req), ws(req), parse(archivedQuery, req.query).archived === 'true', req.query)));
  r.post('/accounts', gate(F.accounts, W), async (req, res) => res.status(201).json(await ledger.createAccount(actor(req), ws(req), parse(accountBody, req.body))));
  r.patch('/accounts/:id', gate(F.accounts, U), async (req, res) => res.json(await ledger.updateAccount(actor(req), ws(req), id(req), parse(accountPatch, req.body))));

  // ---- journal entries
  r.get('/journals', gate(F.ledger, R), async (req, res) => res.json(await ledger.journals(actor(req), ws(req), parse(journalListQuery, req.query))));
  r.post('/journals', gate(F.ledger, W), async (req, res) => res.status(201).json(await ledger.createJournal(actor(req), ws(req), parse(journalBody, req.body))));
  r.get('/journals/:id', gate(F.ledger, R), async (req, res) => res.json(await ledger.journal(actor(req), ws(req), id(req))));
  r.patch('/journals/:id', gate(F.ledger, W), async (req, res) => res.json(await ledger.updateJournal(actor(req), ws(req), id(req), parse(journalPatch, req.body))));
  r.delete('/journals/:id', gate(F.ledger, W), async (req, res) => res.json(await ledger.deleteJournal(actor(req), ws(req), id(req))));
  r.post('/journals/:id/post', gate(F.ledger, U), async (req, res) => res.json(await ledger.postJournal(actor(req), ws(req), id(req))));
  r.post('/journals/:id/reverse', gate(F.ledger, U), async (req, res) =>
    res.status(201).json(await ledger.reverse(actor(req), ws(req), id(req), parse(reverseBody, req.body ?? {}))));

  // ---- subledgers
  r.get('/receivables', gate(F.receivables, R), async (req, res) => res.json(await subledgers.receivables(actor(req), ws(req), parse(subledgerQuery, req.query))));
  r.get('/payables', gate(F.payables, R), async (req, res) => res.json(await subledgers.payables(actor(req), ws(req), parse(subledgerQuery, req.query))));
  r.get('/expenses', gate(F.expenses, R), async (req, res) => res.json(await subledgers.expenses(actor(req), ws(req), parse(subledgerQuery, req.query))));
  r.get('/expense-policy', gate(F.expenses, R), async (req, res) => res.json(await captures.policy(actor(req), ws(req))));
  r.put('/expense-policy', gate(F.expenses, U), async (req, res) => res.json(await captures.savePolicy(actor(req), ws(req), parse(expensePolicyBody, req.body))));
  r.get('/bill-captures', gate(F.payables, R), async (req, res) => res.json(await captures.listBillCaptures(actor(req), ws(req))));
  r.post('/bill-captures', gate(F.payables, W), receiptUpload, async (req, res) => res.status(201).json(await captures.captureBill(actor(req), ws(req), req.file)));
  r.post('/bill-captures/:id/confirm', gate(F.payables, W), async (req, res) =>
    res.status(201).json(await captures.confirmBill(actor(req), ws(req), id(req), parse(confirmBillBody, req.body))));
  r.get('/bill-captures/:id/file', gate(F.payables, R), async (req, res) => {
    const file = await captures.file(actor(req), ws(req), id(req), 'bill');
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${file.fileName.replace(/"/g, '')}"`);
    res.send(file.fileBytes);
  });

  // ---- reports
  r.get('/reports/trial-balance', gate(F.reports, R), async (req, res) => res.json(await reports.trialBalance(actor(req), ws(req), parse(asOfQuery, req.query))));
  r.get('/reports/profit-and-loss', gate(F.reports, R), async (req, res) => res.json(await reports.profitAndLoss(actor(req), ws(req), parse(rangeQuery, req.query))));
  r.get('/reports/balance-sheet', gate(F.reports, R), async (req, res) => res.json(await reports.balanceSheet(actor(req), ws(req), parse(asOfQuery, req.query))));
  r.get('/reports/account-ledger', gate(F.reports, R), async (req, res) => res.json(await reports.accountLedger(actor(req), ws(req), parse(accountLedgerQuery, req.query))));
  r.get('/reports/cash-flow', gate(F.reports, R), async (req, res) => res.json(await reports.cashFlow(actor(req), ws(req), parse(cashFlowQuery, req.query))));
  r.get('/reports/profit-and-loss/periods', gate(F.reports, R), async (req, res) =>
    res.json(await reports.profitAndLossByPeriod(actor(req), ws(req), parse(periodicQuery, req.query))));
  r.get('/reports/profit-and-loss/segments', gate(F.reports, R), async (req, res) =>
    res.json(await reports.profitAndLossBySegment(actor(req), ws(req), parse(segmentQuery, req.query))));

  // ---- period close
  r.get('/periods', gate(F.periods, R), async (req, res) => res.json(await close.periods(actor(req), ws(req), parse(periodsQuery, req.query))));
  r.get('/periods/:id', gate(F.periods, R), async (req, res) => res.json(await close.period(actor(req), ws(req), id(req))));
  r.post('/periods/:id/close', gate(F.periods, U), async (req, res) => res.json(await close.close(actor(req), ws(req), id(req), parse(closeBody, req.body ?? {}))));
  r.post('/periods/:id/reopen', gate(F.periods, D), async (req, res) => res.json(await close.reopen(actor(req), ws(req), id(req), parse(reopenBody, req.body))));
  r.post('/periods/:id/tasks', gate(F.periods, W), async (req, res) => res.status(201).json(await close.addTask(actor(req), ws(req), id(req), parse(taskBody, req.body))));
  r.get('/close-template', gate(F.periods, R), async (req, res) => res.json(await close.template(actor(req), ws(req))));
  r.post('/close-template', gate(F.periods, U), async (req, res) => res.status(201).json(await close.addTask(actor(req), ws(req), null, parse(taskBody, req.body))));
  r.patch('/close-tasks/:id', gate(F.periods, W), async (req, res) => res.json(await close.updateTask(actor(req), ws(req), id(req), parse(taskPatch, req.body))));
  r.delete('/close-tasks/:id', gate(F.periods, U), async (req, res) => res.json(await close.deleteTask(actor(req), ws(req), id(req))));

  // ---- banking
  r.get('/bank-accounts', gate(F.banking, R), async (req, res) => res.json(await banking.accounts(actor(req), ws(req))));
  r.post('/bank-accounts', gate(F.banking, U), async (req, res) => res.status(201).json(await banking.createAccount(actor(req), ws(req), parse(bankAccountBody, req.body))));
  r.patch('/bank-accounts/:id', gate(F.banking, U), async (req, res) => res.json(await banking.updateAccount(actor(req), ws(req), id(req), parse(bankAccountPatch, req.body))));
  r.get('/bank-accounts/:id/statements', gate(F.banking, R), async (req, res) =>
    res.json(
      await banking.statements(actor(req), ws(req), id(req), {
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
      }),
    ),
  );
  r.post('/bank-accounts/:id/statements', gate(F.banking, W), async (req, res) =>
    res.status(201).json(await banking.importStatement(actor(req), ws(req), id(req), parse(statementBody, req.body))));
  r.get('/bank-statements/:id', gate(F.banking, R), async (req, res) => res.json(await banking.statement(actor(req), ws(req), id(req))));
  r.delete('/bank-statements/:id', gate(F.banking, U), async (req, res) => res.json(await banking.deleteStatement(actor(req), ws(req), id(req))));
  r.get('/bank-statements/:id/candidates', gate(F.banking, R), async (req, res) =>
    res.json(await banking.candidates(actor(req), ws(req), id(req), parse(candidatesQuery, req.query))));
  r.post('/bank-statements/:id/auto-match', gate(F.banking, W), async (req, res) => res.json(await banking.autoMatch(actor(req), ws(req), id(req))));
  r.post('/bank-statements/:id/apply-rules', gate(F.banking, U), async (req, res) => res.json(await banking.applyRules(actor(req), ws(req), id(req))));
  r.post('/bank-statements/:id/reconcile', gate(F.banking, U), async (req, res) => res.json(await banking.reconcile(actor(req), ws(req), id(req))));
  r.post('/bank-statements/:id/unreconcile', gate(F.banking, D), async (req, res) => res.json(await banking.unreconcile(actor(req), ws(req), id(req))));
  r.post('/bank-lines/:id/match', gate(F.banking, W), async (req, res) => res.json(await banking.match(actor(req), ws(req), id(req), parse(matchBody, req.body))));
  r.post('/bank-lines/:id/unmatch', gate(F.banking, W), async (req, res) => res.json(await banking.unmatch(actor(req), ws(req), id(req))));
  r.post('/bank-lines/:id/exclude', gate(F.banking, W), async (req, res) => res.json(await banking.exclude(actor(req), ws(req), id(req), parse(excludeBody, req.body))));
  r.post('/bank-lines/:id/entry', gate(F.banking, U), async (req, res) => res.status(201).json(await banking.createEntry(actor(req), ws(req), id(req), parse(entryBody, req.body))));
  r.get('/bank-rules', gate(F.banking, R), async (req, res) => res.json(await banking.listRules(actor(req), ws(req))));
  r.post('/bank-rules', gate(F.banking, U), async (req, res) => res.status(201).json(await banking.createRule(actor(req), ws(req), parse(ruleBody, req.body))));
  r.delete('/bank-rules/:id', gate(F.banking, U), async (req, res) => res.json(await banking.deleteRule(actor(req), ws(req), id(req))));
  r.get('/bank-feeds', gate(F.banking, R), async (req, res) => res.json(await feeds.list(actor(req), ws(req))));
  r.post('/bank-feeds', gate(F.banking, U), async (req, res) => res.status(201).json(await feeds.connect(actor(req), ws(req), parse(feedConnectBody, req.body))));
  r.patch('/bank-feeds/:id', gate(F.banking, U), async (req, res) => res.json(await feeds.update(actor(req), ws(req), id(req), parse(feedPatchBody, req.body))));
  r.post('/bank-feeds/:id/sync', gate(F.banking, W), async (req, res) => res.json(await feeds.sync(actor(req), ws(req), id(req))));
  r.post('/bank-feeds/:id/import', gate(F.banking, W), feedUpload, async (req, res) => {
    if (!req.file) throw new ValidationError({ file: 'Choose an OFX or CSV file' });
    res.json(await feeds.importFile(actor(req), ws(req), id(req), req.file));
  });
  r.post('/bank-feeds/:id/disconnect', gate(F.banking, U), async (req, res) => res.json(await feeds.disconnect(actor(req), ws(req), id(req))));

  // ---- recurring journals
  r.get('/recurring', gate(F.recurring, R), async (req, res) =>
    res.json(
      await recurring.list(actor(req), ws(req), {
        page: req.query.page === undefined ? undefined : Number(req.query.page),
        pageSize: req.query.pageSize === undefined ? undefined : Number(req.query.pageSize),
      }),
    ),
  );
  r.post('/recurring', gate(F.recurring, U), async (req, res) => res.status(201).json(await recurring.create(actor(req), ws(req), parse(recurringBody, req.body))));
  r.get('/recurring/:id', gate(F.recurring, R), async (req, res) => res.json(await recurring.get(actor(req), ws(req), id(req))));
  r.patch('/recurring/:id', gate(F.recurring, U), async (req, res) => res.json(await recurring.update(actor(req), ws(req), id(req), parse(recurringPatch, req.body))));
  r.delete('/recurring/:id', gate(F.recurring, U), async (req, res) => res.json(await recurring.remove(actor(req), ws(req), id(req))));
  r.post('/recurring/:id/run', gate(F.recurring, U), async (req, res) => res.status(201).json(await recurring.runNow(actor(req), ws(req), id(req))));

  // ---- revenue recognition
  r.get('/revenue/summary', gate(F.revenue, R), async (req, res) => res.json(await revenue.summary(actor(req), ws(req))));
  r.get('/revenue/schedules', gate(F.revenue, R), async (req, res) => res.json(await revenue.list(actor(req), ws(req), parse(revListQuery, req.query))));
  r.post('/revenue/schedules', gate(F.revenue, W), async (req, res) => res.status(201).json(await revenue.create(actor(req), ws(req), parse(revScheduleBody, req.body))));
  r.post('/revenue/schedules/preview', gate(F.revenue, R), async (req, res) => res.json(revenue.preview(parse(revPreviewBody, req.body))));
  r.get('/revenue/schedules/:id', gate(F.revenue, R), async (req, res) => res.json(await revenue.get(actor(req), ws(req), id(req))));
  r.post('/revenue/schedules/:id/cancel', gate(F.revenue, U), async (req, res) =>
    res.json(await revenue.cancel(actor(req), ws(req), id(req), parse(revCancelBody, req.body))));
  r.get('/revenue/invoices', gate(F.revenue, R), async (req, res) => res.json(await revenue.invoices(actor(req), ws(req), parse(revInvoiceQuery, req.query))));
  r.post('/revenue/run', gate(F.revenue, U), async (req, res) => res.json(await revenue.run(actor(req), ws(req), parse(revRunBody, req.body ?? {}))));

  // ---- segments
  r.get('/segments', gate(F.ledger, R), async (req, res) => res.json(await segments.options(actor(req), ws(req))));
  r.get('/segments/manage', gate(F.segments, R), async (req, res) => res.json(await segments.manage(actor(req), ws(req))));
  r.post('/classes', gate(F.segments, W), async (req, res) => res.status(201).json(await segments.createClass(actor(req), ws(req), parse(classBody, req.body))));
  r.patch('/classes/:id', gate(F.segments, U), async (req, res) => res.json(await segments.updateClass(actor(req), ws(req), id(req), parse(classPatch, req.body))));

  // ---- global: currencies, entities, intercompany, consolidation
  const global = new GlobalFinanceService(deps.sql, access);
  r.get('/currencies', gate(F.currencies, R), async (req, res) => res.json(await global.currencies(actor(req), ws(req))));
  r.get('/exchange-rates', gate(F.currencies, R), async (req, res) => res.json(await global.rates(actor(req), ws(req), parse(ratesQuery, req.query))));
  r.post('/exchange-rates', gate(F.currencies, U), async (req, res) => res.status(201).json(await global.saveRates(actor(req), ws(req), [parse(rateBody, req.body)])));
  r.post('/exchange-rates/import', gate(F.currencies, U), async (req, res) =>
    res.status(201).json(await global.saveRates(actor(req), ws(req), parse(ratesImportBody, req.body).rates)));
  r.delete('/exchange-rates/:id', gate(F.currencies, D), async (req, res) => res.json(await global.deleteRate(actor(req), ws(req), id(req))));
  r.get('/fx/convert', gate(F.ledger, R), async (req, res) => res.json(await global.convert(actor(req), ws(req), parse(convertQuery, req.query))));
  r.get('/revaluation', gate(F.currencies, R), async (req, res) => res.json(await global.revaluationPreview(actor(req), ws(req), parse(revaluationQuery, req.query))));
  r.post('/revaluation', gate(F.currencies, U), async (req, res) => res.status(201).json(await global.revalue(actor(req), ws(req), parse(revaluationBody, req.body))));
  r.get('/entities', gate(F.entities, R), async (req, res) => res.json(await global.entities(actor(req), ws(req))));
  r.patch('/entities/current', gate(F.entities, U), async (req, res) => res.json(await global.updateEntity(actor(req), ws(req), parse(entityPatch, req.body))));
  r.get('/intercompany', gate(F.intercompany, R), async (req, res) => res.json(await global.intercompany(actor(req), ws(req), parse(intercompanyQuery, req.query))));
  r.post('/intercompany', gate(F.intercompany, U), async (req, res) =>
    res.status(201).json(await global.createIntercompany(actor(req), ws(req), parse(intercompanyBody, req.body))));
  r.post('/intercompany/:id/reverse', gate(F.intercompany, D), async (req, res) =>
    res.json(await global.reverseIntercompany(actor(req), ws(req), id(req), parse(intercompanyReverseBody, req.body))));
  r.get('/consolidation', gate(F.consolidation, R), async (req, res) => res.json(await global.consolidation(actor(req), ws(req), parse(consolidationQuery, req.query))));

  // ---- planning (EPM): budgets, forecasts, scenarios, variance
  const planning = new PlanningService(deps.sql, access, deps.approvals ?? null);
  deps.approvals?.register(PLAN_APPROVAL_TYPE, { label: 'Budget or forecast', manageSlug: F.planning, handler: planning.onDecision, defaults: PLAN_APPROVAL_DEFAULTS });
  r.get('/plans', gate(F.planning, R), async (req, res) => res.json(await planning.list(actor(req), ws(req), parse(plansQuery, req.query))));
  r.post('/plans', gate(F.planning, W), async (req, res) => res.status(201).json(await planning.create(actor(req), ws(req), parse(planBody, req.body))));
  r.get('/plans/compare', gate(F.variance, R), async (req, res) => res.json(await planning.compare(actor(req), ws(req), parse(compareQuery, req.query))));
  r.get('/plans/variance', gate(F.variance, R), async (req, res) => res.json(await planning.variance(actor(req), ws(req), parse(varianceQuery, req.query))));
  r.get('/plans/:id', gate(F.planning, R), async (req, res) => res.json(await planning.get(actor(req), ws(req), id(req))));
  r.patch('/plans/:id', gate(F.planning, W), async (req, res) => res.json(await planning.update(actor(req), ws(req), id(req), parse(planPatch, req.body))));
  r.delete('/plans/:id', gate(F.planning, D), async (req, res) => res.json(await planning.remove(actor(req), ws(req), id(req))));
  r.put('/plans/:id/cells', gate(F.planning, W), async (req, res) => res.json(await planning.saveCells(actor(req), ws(req), id(req), parse(cellsBody, req.body))));
  r.post('/plans/:id/spread', gate(F.planning, W), async (req, res) => res.json(await planning.spread(actor(req), ws(req), id(req), parse(spreadBody, req.body))));
  r.post('/plans/:id/adjust', gate(F.planning, W), async (req, res) => res.json(await planning.adjust(actor(req), ws(req), id(req), parse(adjustBody, req.body))));
  r.post('/plans/:id/forecast', gate(F.planning, W), async (req, res) => res.json(await planning.refreshForecast(actor(req), ws(req), id(req), parse(forecastBody, req.body))));
  r.post('/plans/:id/submit', gate(F.planning, W), async (req, res) => res.json(await planning.submit(actor(req), ws(req), id(req))));
  r.post('/plans/:id/lock', gate(F.planning, U), async (req, res) => res.json(await planning.lock(actor(req), ws(req), id(req))));
  r.post('/plans/:id/archive', gate(F.planning, U), async (req, res) => res.json(await planning.archive(actor(req), ws(req), id(req))));
  r.post('/plans/:id/primary', gate(F.planning, U), async (req, res) => res.json(await planning.makePrimary(actor(req), ws(req), id(req))));
  r.post('/plans/:id/version', gate(F.planning, W), async (req, res) => res.status(201).json(await planning.newVersion(actor(req), ws(req), id(req))));

  const forecast = new CashForecastService(deps.sql, access);
  r.get('/cash-forecast', gate(CASH_FORECAST_SLUG, R), async (req, res) => res.json(await forecast.forecast(actor(req), ws(req), parse(forecastQuery, req.query))));

  // ---- settings
  r.get('/settings', gate(F.settings, R), async (req, res) => res.json(await ledger.settings(actor(req), ws(req))));
  r.patch('/settings', gate(F.settings, U), async (req, res) => res.json(await ledger.updateSettings(actor(req), ws(req), parse(settingsPatch, req.body))));

  if (deps.orm) {
    const control = new ControlService(new OrmUnitOfWork(deps.orm, deps.logger), access);
    r.get('/control/settings', gate(F.settings, R), async (req, res) => res.json(await control.settings(actor(req), ws(req))));
    r.patch('/control/settings', gate(F.settings, U), async (req, res) => res.json(await control.saveSettings(actor(req), ws(req), parse(controlSettingsPatch, req.body))));
    r.get('/cockpit', gate(F.cockpit, R), async (req, res) => res.json(await control.cockpit(actor(req), ws(req))));

    r.get('/assets', gate(F.assets, R), async (req, res) => res.json(await control.assets(actor(req), ws(req), req.query)));
    r.post('/assets', gate(F.assets, W), async (req, res) => res.status(201).json(await control.createAsset(actor(req), ws(req), parse(assetBody, req.body))));
    r.post('/assets/depreciate', gate(F.assets, U), async (req, res) => res.json(await control.depreciate(actor(req), ws(req), parse(depRunBody, req.body ?? {}))));
    r.post('/assets/:id/dispose', gate(F.assets, U), async (req, res) => res.json(await control.disposeAsset(actor(req), ws(req), id(req), parse(assetDisposeBody, req.body))));
    r.post('/assets/:id/impair', gate(F.assets, U), async (req, res) => res.json(await control.impairAsset(actor(req), ws(req), id(req), parse(assetImpairBody, req.body))));

    r.get('/tax/codes', gate(F.tax, R), async (req, res) => res.json(await control.taxCodes(actor(req), ws(req), req.query)));
    r.post('/tax/codes', gate(F.tax, W), async (req, res) => res.status(201).json(await control.createTaxCode(actor(req), ws(req), parse(taxCodeBody, req.body))));
    r.get('/tax/settings', gate(F.tax, R), async (req, res) => res.json(await control.taxSettings(actor(req), ws(req))));
    r.patch('/tax/settings', gate(F.tax, U), async (req, res) => res.json(await control.updateTaxSettings(actor(req), ws(req), parse(taxSettingsPatch, req.body))));
    r.post('/tax/nexus', gate(F.tax, W), async (req, res) => res.status(201).json(await control.saveTaxNexus(actor(req), ws(req), parse(taxNexusBody, req.body))));
    r.get('/tax/preview', gate(F.tax, R), async (req, res) => res.json(await control.taxPreview(actor(req), ws(req), req.query as { periodStart?: string; periodEnd?: string })));
    r.get('/tax/returns', gate(F.tax, R), async (req, res) => res.json(await control.taxReturns(actor(req), ws(req), req.query)));
    r.post('/tax/returns', gate(F.tax, U), async (req, res) => res.status(201).json(await control.fileTaxReturn(actor(req), ws(req), parse(taxReturnBody, req.body))));
    r.post('/tax/invoices/:id/einvoice', gate(F.tax, U), async (req, res) => res.json(await control.issueEinvoice(actor(req), ws(req), id(req))));

    r.get('/reconciliations', gate(F.recs, R), async (req, res) => res.json(await control.recs(actor(req), ws(req), req.query)));
    r.post('/reconciliations', gate(F.recs, W), async (req, res) => res.status(201).json(await control.openRec(actor(req), ws(req), parse(recOpenBody, req.body))));
    r.post('/reconciliations/:id/prepare', gate(F.recs, W), async (req, res) => res.json(await control.prepareRec(actor(req), ws(req), id(req), parse(recPrepareBody, req.body))));
    r.post('/reconciliations/:id/certify', gate(F.recs, U), async (req, res) => res.json(await control.certifyRec(actor(req), ws(req), id(req))));

    r.get('/allocations', gate(F.allocations, R), async (req, res) => res.json(await control.allocations(actor(req), ws(req), req.query)));
    r.post('/allocations', gate(F.allocations, W), async (req, res) => res.status(201).json(await control.createAllocation(actor(req), ws(req), parse(allocationBody, req.body))));
    r.post('/allocations/:id/run', gate(F.allocations, U), async (req, res) => res.status(201).json(await control.runAllocation(actor(req), ws(req), id(req), parse(allocationRunBody, req.body))));

    r.get('/schedules', gate(F.schedules, R), async (req, res) => res.json(await control.schedules(actor(req), ws(req), req.query)));
    r.post('/schedules', gate(F.schedules, W), async (req, res) => res.status(201).json(await control.createSchedule(actor(req), ws(req), parse(scheduleBody, req.body))));
    r.post('/schedules/run', gate(F.schedules, U), async (req, res) => res.json(await control.runSchedules(actor(req), ws(req), parse(scheduleRunBody, req.body ?? {}))));

    r.get('/approvals', gate(F.approvals, R), async (req, res) => res.json(await control.approvals(actor(req), ws(req), req.query)));
    r.post('/approvals/:id/decide', gate(F.approvals, U), async (req, res) => res.json(await control.decideApproval(actor(req), ws(req), id(req), parse(approvalDecisionBody, req.body))));

    r.get('/year-end', gate(F.yearEnd, R), async (req, res) => res.json(await control.yearEndPreview(actor(req), ws(req), Number(req.query.fiscalYear ?? new Date().getUTCFullYear()))));
    r.post('/year-end', gate(F.yearEnd, U), async (req, res) => res.status(201).json(await control.runYearEnd(actor(req), ws(req), parse(yearEndBody, req.body))));

    r.get('/flux', gate(F.flux, R), async (req, res) => res.json(await control.flux(actor(req), ws(req), parse(fluxQuery, req.query))));
    r.post('/flux/notes', gate(F.flux, W), async (req, res) => res.status(201).json(await control.saveFluxNote(actor(req), ws(req), parse(fluxNoteBody, req.body))));

    r.get('/credit', gate(F.credit, R), async (req, res) => res.json(await control.credit(actor(req), ws(req), req.query)));
    r.put('/credit', gate(F.credit, U), async (req, res) => res.json(await control.saveCredit(actor(req), ws(req), parse(creditBody, req.body))));
    r.get('/dunning', gate(F.credit, R), async (req, res) => res.json(await control.dunning(actor(req), ws(req), req.query)));
    r.post('/dunning', gate(F.credit, U), async (req, res) => res.status(201).json(await control.runDunning(actor(req), ws(req), parse(dunningBody, req.body ?? {}))));

    r.get('/treasury', gate(F.treasury, R), async (req, res) => res.json(await control.treasury(actor(req), ws(req))));
    r.get('/leases', gate(F.leases, R), async (req, res) => res.json(await control.leases(actor(req), ws(req), req.query)));
    r.post('/leases', gate(F.leases, W), async (req, res) => res.status(201).json(await control.createLease(actor(req), ws(req), parse(leaseBody, req.body))));
    r.post('/leases/run', gate(F.leases, U), async (req, res) => res.json(await control.runLeases(actor(req), ws(req), parse(leaseRunBody, req.body ?? {}))));

    r.get('/provisions/preview', gate(F.provisions, R), async (req, res) => res.json(await control.provisionPreview(actor(req), ws(req), parse(provisionBody, req.query))));
    r.post('/provisions', gate(F.provisions, U), async (req, res) => res.status(201).json(await control.postProvision(actor(req), ws(req), parse(provisionBody, req.body ?? {}))));

    r.get('/saved-reports', gate(F.reports, R), async (req, res) => res.json(await control.reports(actor(req), ws(req))));
    r.post('/saved-reports', gate(F.reports, W), async (req, res) => res.status(201).json(await control.saveReport(actor(req), ws(req), parse(reportBody, req.body))));

    r.get('/ic-matches', gate(F.icMatch, R), async (req, res) => res.json(await control.icMatches(actor(req), ws(req), req.query)));
    r.post('/ic-matches', gate(F.icMatch, U), async (req, res) => res.status(201).json(await control.matchIc(actor(req), ws(req), parse(icMatchBody, req.body))));
    r.get('/budget-control', gate(F.planning, R), async (req, res) => res.json(await control.budgetControl(actor(req), ws(req), req.query)));

    const advanced = new AdvancedFinanceService(new OrmUnitOfWork(deps.orm, deps.logger), access);
    r.get('/cash-application', gate(F.cashApplication, R), async (req, res) => res.json(await advanced.cashApplication(actor(req), ws(req))));
    r.post('/cash-receipts', gate(F.cashApplication, W), async (req, res) => res.status(201).json(await advanced.createReceipt(actor(req), ws(req), parse(cashReceiptBody, req.body))));
    r.post('/cash-receipts/:id/apply', gate(F.cashApplication, U), async (req, res) => res.json(await advanced.applyReceipt(actor(req), ws(req), id(req), parse(cashApplyBody, req.body))));
    r.get('/withholding/preview', gate(F.withholding, R), async (req, res) => res.json(await advanced.withholdingPreview(actor(req), ws(req), parse(withholdingBody, req.query))));
    r.get('/withholding', gate(F.withholding, R), async (req, res) => res.json(await advanced.withholdingRuns(actor(req), ws(req))));
    r.post('/withholding', gate(F.withholding, U), async (req, res) => res.status(201).json(await advanced.postWithholding(actor(req), ws(req), parse(withholdingBody, req.body ?? {}))));
    r.get('/deferred-tax/preview', gate(F.deferredTax, R), async (req, res) => res.json(await advanced.deferredTaxPreview(actor(req), ws(req), parse(deferredTaxBody, req.query))));
    r.get('/deferred-tax', gate(F.deferredTax, R), async (req, res) => res.json(await advanced.deferredTaxRuns(actor(req), ws(req))));
    r.post('/deferred-tax', gate(F.deferredTax, U), async (req, res) => res.status(201).json(await advanced.postDeferredTax(actor(req), ws(req), parse(deferredTaxBody, req.body ?? {}))));
    r.get('/books', gate(F.books, R), async (req, res) => res.json(await advanced.books(actor(req), ws(req))));
    r.get('/books/:id/trial-balance', gate(F.books, R), async (req, res) => res.json(await advanced.bookTrialBalance(actor(req), ws(req), id(req), parse(bookQuery, req.query))));
    r.post('/books/:id/adjustments', gate(F.books, W), async (req, res) => res.status(201).json(await advanced.addBookAdjustment(actor(req), ws(req), id(req), parse(bookAdjustmentBody, req.body))));
    r.get('/ic-netting', gate(F.icNetting, R), async (req, res) => res.json(await advanced.icNettingPreview(actor(req), ws(req))));
    r.post('/ic-netting', gate(F.icNetting, W), async (req, res) => res.status(201).json(await advanced.proposeNetting(actor(req), ws(req), parse(icNettingBody, req.body))));
    r.post('/ic-netting/:id/settle', gate(F.icNetting, U), async (req, res) => res.json(await advanced.settleNetting(actor(req), ws(req), id(req))));
    r.get('/close-pack', gate(F.closePack, R), async (req, res) => res.json(await advanced.closePack(actor(req), ws(req), parse(closePackQuery, req.query))));
    r.get('/fx-exposure', gate(F.fxExposure, R), async (req, res) => res.json(await advanced.fxExposure(actor(req), ws(req))));
    r.get('/payment-runs', gate(F.paymentRuns, R), async (req, res) => res.json(await advanced.paymentRuns(actor(req), ws(req))));
  }

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await subledgers.tick();
    } catch (error) {
      deps.logger.error({ error: error instanceof Error ? error.message : String(error) }, 'finance sync tick failed');
    }
    try {
      await recurring.tick();
    } catch (error) {
      deps.logger.error({ error: error instanceof Error ? error.message : String(error) }, 'finance recurring tick failed');
    }
    try {
      await revenue.tick();
    } catch (error) {
      deps.logger.error({ error: error instanceof Error ? error.message : String(error) }, 'finance revenue tick failed');
    }
    try {
      await feeds.tick();
    } catch (error) {
      deps.logger.error({ error: error instanceof Error ? error.message : String(error) }, 'finance bank feed tick failed');
    } finally {
      running = false;
    }
  };

  return {
    mounts: [{ path: '/api/v1/workspaces/:workspaceId/finance', router: r }],
    tick: async () => {
      await subledgers.tick();
      await recurring.tick();
      await revenue.tick();
      await feeds.tick();
    },
    start() {
      if (timer) return;
      const first = setTimeout(() => void tick(), 45_000);
      first.unref();
      timer = setInterval(() => void tick(), TICK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
