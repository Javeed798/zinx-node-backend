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
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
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
    res.json(await ledger.accounts(actor(req), ws(req), parse(archivedQuery, req.query).archived === 'true')));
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
