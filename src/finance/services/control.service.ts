import { randomUUID } from 'node:crypto';

import { In } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import {
  FinAccountRecItemRecord,
  FinAccountRecRecord,
  FinAllocationRuleRecord,
  FinAllocationRunRecord,
  FinAllocationTargetRecord,
  FinControlSettingsRecord,
  FinCreditLimitRecord,
  FinDunningNoticeRecord,
  FinDunningRunRecord,
  FinFaDepreciationRecord,
  FinFixedAssetRecord,
  FinFluxNoteRecord,
  FinIcMatchRecord,
  FinJournalApprovalRecord,
  FinLeasePeriodRecord,
  FinLeaseRecord,
  FinProvisionRecord,
  FinSavedReportRecord,
  FinScheduleLineRecord,
  FinScheduleRecord,
  FinTaxCodeRecord,
  FinTaxReturnRecord,
  FinYearEndRunRecord,
} from '../../persistence/finance-control.records.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import { money, nextNumber, todayIso } from '../../supply/common.js';
import { readPage, type PageQuery } from '../../http/page.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F, SOURCE_TYPES } from '../common.js';
import {
  applyInvoiceTax, invoiceTaxBoxes, issueInvoiceEinvoice, loadTaxNexus, loadTaxSettings, saveTaxSettings, upsertNexus,
} from '../invoice-tax.js';
import { assertBudgetControl, assertOpenPeriod, createJournal, ensureSystemAccount, type JournalLineInput } from '../journal.js';

type ListQuery = { page?: unknown; pageSize?: unknown };

function requestedPage(query?: ListQuery): PageQuery | null {
  if (!query || query.page === undefined || query.page === '') return null;
  return readPage(query);
}

function pageFields(total: number, page: PageQuery | null) {
  const pageSize = page?.pageSize ?? Math.max(total, 1);
  return {
    total,
    page: page?.page ?? 1,
    pageSize,
    totalPages: total === 0 ? 1 : Math.ceil(total / pageSize),
  };
}

function pageWindow(page: PageQuery | null) {
  return page ? { skip: page.offset, take: page.pageSize } : {};
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const uuid = z.string().uuid();

export const controlSettingsPatch = z.object({
  requireJournalApproval: z.boolean().optional(),
  journalApprovalThreshold: z.coerce.number().min(0).max(1e13).optional(),
  budgetControlMode: z.enum(['off', 'warn', 'block']).optional(),
  dunningDays: z.array(z.coerce.number().int().min(1).max(365)).min(1).max(4).optional(),
  defaultTaxCodeId: uuid.nullable().optional(),
  deferredTaxRate: z.coerce.number().min(0).max(100).optional(),
  withholdingRate: z.coerce.number().min(0).max(100).optional(),
});

export const assetBody = z.object({
  name: z.string().trim().min(2).max(180),
  category: z.string().trim().min(1).max(40).default('equipment'),
  acquiredOn: isoDate,
  inServiceOn: isoDate.optional(),
  cost: z.coerce.number().gt(0).max(1e13),
  salvage: z.coerce.number().min(0).max(1e13).default(0),
  usefulLifeMonths: z.coerce.number().int().min(1).max(600),
  method: z.enum(['straight_line', 'declining_balance', 'none']).default('straight_line'),
  taxMethod: z.enum(['straight_line', 'declining_balance', 'none', 'macrs']).default('straight_line'),
  taxLifeMonths: z.coerce.number().int().min(1).max(600).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export const assetDisposeBody = z.object({
  disposedOn: isoDate,
  proceeds: z.coerce.number().min(0).max(1e13).default(0),
});
export const assetImpairBody = z.object({ amount: z.coerce.number().gt(0).max(1e13), asOf: isoDate.optional() });
export const depRunBody = z.object({ through: isoDate.optional() });

export const taxCodeBody = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(120),
  kind: z.enum(['vat', 'gst', 'sales', 'withholding', 'exempt']).default('vat'),
  rate: z.coerce.number().min(0).max(100),
  jurisdiction: z.string().trim().max(80).nullable().optional(),
  recoverable: z.boolean().default(true),
  reverseCharge: z.boolean().default(false),
});
export const taxReturnBody = z.object({ periodStart: isoDate, periodEnd: isoDate, notes: z.string().trim().max(2000).nullable().optional() });
export const taxSettingsPatch = z.object({
  regime: z.enum(['IN', 'EU', 'US', 'GB']).optional(),
  gstin: z.string().trim().max(20).nullable().optional(),
  legalName: z.string().trim().max(160).nullable().optional(),
  homeState: z.string().trim().min(2).max(40).optional(),
  homeCountry: z.string().trim().length(2).optional(),
  originPostcode: z.string().trim().max(16).nullable().optional(),
  einvoiceEnabled: z.boolean().optional(),
  ewayEnabled: z.boolean().optional(),
  ewayThreshold: z.coerce.number().min(0).max(1e13).optional(),
});
export const taxNexusBody = z.object({
  country: z.string().trim().length(2),
  region: z.string().trim().min(2).max(40),
  registered: z.boolean().default(true),
  taxId: z.string().trim().max(40).nullable().optional(),
  rate: z.coerce.number().min(0).max(100).default(0),
});

export const recOpenBody = z.object({ accountId: uuid, periodEnd: isoDate });
export const recPrepareBody = z.object({
  items: z.array(z.object({
    description: z.string().trim().min(1).max(300),
    amount: z.coerce.number(),
    itemDate: isoDate.nullable().optional(),
  })).max(200),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export const allocationBody = z.object({
  name: z.string().trim().min(2).max(120),
  sourceAccountId: uuid,
  sourceDepartmentId: uuid.nullable().optional(),
  basis: z.enum(['percent', 'equal', 'headcount']).default('percent'),
  targets: z.array(z.object({
    accountId: uuid,
    departmentId: uuid.nullable().optional(),
    percent: z.coerce.number().min(0).max(100).default(0),
  })).min(1).max(50),
});
export const allocationRunBody = z.object({ periodEnd: isoDate });

export const scheduleBody = z.object({
  kind: z.enum(['prepaid', 'accrual', 'deferral']),
  name: z.string().trim().min(2).max(180),
  startOn: isoDate,
  periods: z.coerce.number().int().min(1).max(120),
  amount: z.coerce.number().gt(0).max(1e13),
  debitAccountId: uuid,
  creditAccountId: uuid,
});
export const scheduleRunBody = z.object({ through: isoDate.optional() });

export const approvalDecisionBody = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().trim().max(1000).nullable().optional(),
});

export const yearEndBody = z.object({ fiscalYear: z.coerce.number().int().min(1990).max(2200) });
export const fluxNoteBody = z.object({
  accountId: uuid,
  periodEnd: isoDate,
  basis: z.enum(['prior_period', 'prior_year']).default('prior_period'),
  explanation: z.string().trim().min(3).max(2000),
});
export const fluxQuery = z.object({
  periodEnd: isoDate.optional(),
  basis: z.enum(['prior_period', 'prior_year']).default('prior_period'),
});

export const creditBody = z.object({
  companyId: uuid,
  creditLimit: z.coerce.number().min(0).max(1e13),
  hold: z.boolean().optional(),
  riskScore: z.coerce.number().int().min(0).max(100).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export const dunningBody = z.object({ asOf: isoDate.optional() });

export const leaseBody = z.object({
  name: z.string().trim().min(2).max(180),
  lessor: z.string().trim().max(180).nullable().optional(),
  startOn: isoDate,
  termMonths: z.coerce.number().int().min(1).max(600),
  payment: z.coerce.number().gt(0).max(1e13),
  discountRate: z.coerce.number().min(0).max(100),
});
export const leaseRunBody = z.object({ through: isoDate.optional() });

export const provisionBody = z.object({
  asOf: isoDate.optional(),
  method: z.enum(['aging', 'percent']).default('aging'),
  percent: z.coerce.number().min(0).max(100).optional(),
});

export const reportBody = z.object({
  name: z.string().trim().min(2).max(120),
  kind: z.enum(['pnl', 'balance_sheet', 'trial_balance', 'flux', 'cash']),
  definition: z.record(z.string(), z.unknown()).default({}),
});

export const icMatchBody = z.object({
  counterpartyWorkspaceId: uuid,
  periodEnd: isoDate,
  notes: z.string().trim().max(1000).nullable().optional(),
});

function lastDay(year: number, month: number): string {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function monthEnd(date: string): string {
  const [y, m] = date.split('-').map(Number) as [number, number];
  return lastDay(y, m);
}

function addMonthsEnd(date: string, months: number): string {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + months;
  return lastDay(Math.floor(idx / 12), (idx % 12) + 1);
}

function monthEnds(fromExclusive: string | null, through: string, startOn: string): string[] {
  const start = monthEnd(startOn);
  const end = monthEnd(through);
  const out: string[] = [];
  let cursor = fromExclusive ? addMonthsEnd(fromExclusive, 1) : start;
  while (cursor <= end) {
    out.push(cursor);
    cursor = addMonthsEnd(cursor, 1);
  }
  return out;
}

function depAmount(cost: number, salvage: number, life: number, method: string, book: number, monthIndex: number): number {
  if (method === 'none' || life <= 0) return 0;
  const remaining = money(Math.max(0, book - salvage));
  if (remaining <= 0) return 0;
  if (method === 'declining_balance' || method === 'macrs') {
    const factor = method === 'macrs' ? 2 : 2;
    return money(Math.min(remaining, book * (factor / life)));
  }
  const monthly = money((cost - salvage) / life);
  return monthIndex >= life ? remaining : money(Math.min(remaining, monthly));
}

function leasePv(payment: number, annualRate: number, months: number): number {
  const r = annualRate / 100 / 12;
  if (r === 0) return money(payment * months);
  return money(payment * (1 - (1 + r) ** -months) / r);
}

const dr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: amount, credit: 0, description: description ?? null });
const cr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: 0, credit: amount, description: description ?? null });

/** Account id by system key, with a fallback chart code when older books never tagged the account. */
async function accountBy(tx: OrmTx, workspaceId: string, key: Parameters<typeof ensureSystemAccount>[2] | null, code: string): Promise<string> {
  if (key) {
    try {
      return await ensureSystemAccount(tx.sql, workspaceId, key);
    } catch {
      // Fall through to the chart code used by the default books.
    }
  }
  const rows = await tx.sql.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE workspace_id = $1 AND code = $2`, [workspaceId, code]);
  if (!rows[0]) throw new DomainError('FIN_ACCOUNT_MISSING', `Account ${code} is missing from the chart`);
  return rows[0].id;
}

async function glBalance(tx: OrmTx, workspaceId: string, accountId: string, asOf: string): Promise<number> {
  const [row] = await tx.sql.query<{ balance: number; accountType: string }>(
    `SELECT a.account_type AS "accountType",
            coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE l.debit - l.credit END), 0)::float AS balance
       FROM fin_accounts a
       LEFT JOIN fin_journal_lines l ON l.account_id = a.id
       LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $3
      WHERE a.workspace_id = $1 AND a.id = $2
      GROUP BY a.account_type`,
    [workspaceId, accountId, asOf],
  );
  if (!row) throw new NotFoundError('Account', accountId);
  return money(row.accountType === 'asset' || row.accountType === 'expense' ? row.balance : -row.balance);
}

/**
 * Control desks that sit on the ledger: assets, tax, recs, allocations,
 * schedules, approvals, credit, leases and the CFO cockpit.
 *
 * Writes go through TypeORM entities. Ledger balances, aging, flux, working
 * capital and the cockpit stay on SQL because they aggregate posted journals.
 */
export class ControlService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  private async scope(tx: OrmTx, actor: Actor, workspaceId: string, slug: string): Promise<FinanceScope> {
    return this.access.scope(tx.sql, actor, workspaceId, slug);
  }

  private defaultSettings(scope: FinanceScope): FinControlSettingsRecord {
    return {
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      requireJournalApproval: false,
      journalApprovalThreshold: 0,
      budgetControlMode: 'warn',
      dunningDays: [7, 21, 45],
      defaultTaxCodeId: null,
      deferredTaxRate: 25,
      withholdingRate: 0,
      updatedBy: null,
      updatedAt: new Date(),
    };
  }

  /** Read paths must not insert: the unit of work opens those transactions read-only. */
  private async settingsRead(tx: OrmTx, scope: FinanceScope): Promise<FinControlSettingsRecord> {
    return (await tx.em.findOne(FinControlSettingsRecord, { where: { workspaceId: scope.workspaceId } })) ?? this.defaultSettings(scope);
  }

  private async settingsOf(tx: OrmTx, scope: FinanceScope): Promise<FinControlSettingsRecord> {
    let row = await tx.em.findOne(FinControlSettingsRecord, { where: { workspaceId: scope.workspaceId } });
    if (row) return row;
    row = tx.em.create(FinControlSettingsRecord, {
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      requireJournalApproval: false,
      journalApprovalThreshold: 0,
      budgetControlMode: 'warn',
      dunningDays: [7, 21, 45],
      defaultTaxCodeId: null,
      deferredTaxRate: 25,
      withholdingRate: 0,
      updatedBy: null,
      updatedAt: new Date(),
    });
    await tx.em.save(row);
    return row;
  }

  private async post(
    tx: OrmTx,
    scope: FinanceScope,
    actor: Actor,
    entryDate: string,
    memo: string,
    sourceType: string,
    sourceRef: string,
    lines: JournalLineInput[],
  ) {
    assertOpenPeriod(entryDate, scope.settings.lockDate);
    return createJournal(tx.sql, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      entryDate,
      memo,
      currency: scope.settings.baseCurrency,
      lines,
      status: 'posted',
      userId: actor.userId,
      sourceType,
      sourceId: randomUUID(),
      sourceRef,
    });
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.settings);
      const row = await this.settingsOf(tx, scope);
      return {
        requireJournalApproval: row.requireJournalApproval,
        journalApprovalThreshold: row.journalApprovalThreshold,
        budgetControlMode: row.budgetControlMode,
        dunningDays: row.dunningDays,
        defaultTaxCodeId: row.defaultTaxCodeId,
        deferredTaxRate: row.deferredTaxRate,
        withholdingRate: row.withholdingRate,
      };
    });
  }

  async saveSettings(actor: Actor, workspaceId: string, body: z.infer<typeof controlSettingsPatch>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.settings);
      const row = await this.settingsOf(tx, scope);
      if (body.requireJournalApproval !== undefined) row.requireJournalApproval = body.requireJournalApproval;
      if (body.journalApprovalThreshold !== undefined) row.journalApprovalThreshold = body.journalApprovalThreshold;
      if (body.budgetControlMode !== undefined) row.budgetControlMode = body.budgetControlMode;
      if (body.dunningDays !== undefined) row.dunningDays = body.dunningDays;
      if (body.defaultTaxCodeId !== undefined) row.defaultTaxCodeId = body.defaultTaxCodeId;
      if (body.deferredTaxRate !== undefined) row.deferredTaxRate = body.deferredTaxRate;
      if (body.withholdingRate !== undefined) row.withholdingRate = body.withholdingRate;
      row.updatedBy = actor.userId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return {
        requireJournalApproval: row.requireJournalApproval,
        journalApprovalThreshold: row.journalApprovalThreshold,
        budgetControlMode: row.budgetControlMode,
        dunningDays: row.dunningDays,
        defaultTaxCodeId: row.defaultTaxCodeId,
        deferredTaxRate: row.deferredTaxRate,
        withholdingRate: row.withholdingRate,
      };
    });
  }

  /** CFO cockpit: cash runway, working capital, close health and ranked exceptions. Query-built from the live books. */
  async cockpit(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.cockpit);
      const asOf = todayIso();
      const [kpis] = await tx.sql.query<{
        cash: number; ar: number; ap: number; inventory: number; revenue90: number; cogs90: number;
        overdueAr: number; overdueAp: number; drafts: number; unreconciled: number; openRecs: number;
      }>(
        `SELECT
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2
              JOIN fin_accounts a ON a.id = l.account_id AND a.account_type = 'asset' AND a.subtype IN ('cash','bank')
             WHERE l.workspace_id = $1), 0)::float AS cash,
            coalesce((SELECT sum(amount - amount_paid) FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL), 0)::float AS ar,
            coalesce((SELECT sum(total - amount_paid) FROM scm_vendor_invoices WHERE workspace_id = $1 AND status IN ('approved','partially_paid','on_hold') AND kind = 'invoice'), 0)::float AS ap,
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
              JOIN fin_accounts a ON a.id = l.account_id AND a.system_key = 'inventory'
             WHERE l.workspace_id = $1), 0)::float AS inventory,
            coalesce((SELECT sum(l.credit - l.debit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date >= $2::date - 90
              JOIN fin_accounts a ON a.id = l.account_id AND a.account_type = 'revenue'
             WHERE l.workspace_id = $1), 0)::float AS revenue90,
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date >= $2::date - 90
              JOIN fin_accounts a ON a.id = l.account_id AND a.subtype = 'cogs'
             WHERE l.workspace_id = $1), 0)::float AS cogs90,
            coalesce((SELECT sum(amount - amount_paid) FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND due_on < $2::date AND deleted_at IS NULL), 0)::float AS "overdueAr",
            coalesce((SELECT sum(total - amount_paid) FROM scm_vendor_invoices WHERE workspace_id = $1 AND status IN ('approved','partially_paid','on_hold') AND due_date < $2::date), 0)::float AS "overdueAp",
            (SELECT count(*)::int FROM fin_journal_entries WHERE workspace_id = $1 AND status = 'draft') AS drafts,
            (SELECT count(*)::int FROM fin_bank_lines WHERE workspace_id = $1 AND status = 'unmatched') AS unreconciled,
            (SELECT count(*)::int FROM fin_account_recs WHERE workspace_id = $1 AND status <> 'certified') AS "openRecs"`,
        [workspaceId, asOf],
      );
      const burn = await tx.sql.query<{ burn: number }>(
        `SELECT coalesce(sum(l.debit - l.credit), 0)::float / 3 AS burn
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date >= $2::date - 90
           JOIN fin_accounts a ON a.id = l.account_id AND a.account_type = 'expense'
          WHERE l.workspace_id = $1`,
        [workspaceId, asOf],
      );
      const monthlyBurn = money(Math.max(0, burn[0]?.burn ?? 0));
      const cash = money(kpis?.cash ?? 0);
      const dso = (kpis?.revenue90 ?? 0) > 0 ? money(90 * (kpis?.ar ?? 0) / (kpis?.revenue90 ?? 1)) : 0;
      const dio = (kpis?.cogs90 ?? 0) > 0 ? money(90 * (kpis?.inventory ?? 0) / (kpis?.cogs90 ?? 1)) : 0;
      const dpo = (kpis?.cogs90 ?? 0) > 0 ? money(90 * (kpis?.ap ?? 0) / (kpis?.cogs90 ?? 1)) : 0;
      const anomalies = await tx.sql.query(
        `SELECT e.id, e.number, e.entry_date::text AS "entryDate", e.total::float AS total, e.memo
           FROM fin_journal_entries e
          WHERE e.workspace_id = $1 AND e.status = 'posted' AND e.entry_date >= $2::date - 30
            AND e.total > coalesce((SELECT avg(total) * 4 FROM fin_journal_entries WHERE workspace_id = $1 AND status = 'posted' AND entry_date >= $2::date - 180), 0)
          ORDER BY e.total DESC LIMIT 8`,
        [workspaceId, asOf],
      );
      const actions = [
        (kpis?.overdueAr ?? 0) > 0 ? { key: 'dunning', label: 'Chase overdue receivables', amount: kpis?.overdueAr ?? 0, href: '/finance/credit' } : null,
        (kpis?.openRecs ?? 0) > 0 ? { key: 'recs', label: 'Finish account reconciliations', amount: kpis?.openRecs ?? 0, href: '/finance/reconciliations' } : null,
        (kpis?.drafts ?? 0) > 0 ? { key: 'drafts', label: 'Post or clear draft journals', amount: kpis?.drafts ?? 0, href: '/finance/ledger' } : null,
        (kpis?.unreconciled ?? 0) > 0 ? { key: 'bank', label: 'Match unmatched bank lines', amount: kpis?.unreconciled ?? 0, href: '/finance/banking' } : null,
      ].filter(Boolean);
      return {
        currency: scope.settings.baseCurrency,
        asOf,
        kpis: {
          cash,
          runwayMonths: monthlyBurn > 0 ? money(cash / monthlyBurn) : null,
          monthlyBurn,
          dso, dio, dpo,
          ccc: money(dso + dio - dpo),
          workingCapital: money((kpis?.ar ?? 0) + (kpis?.inventory ?? 0) - (kpis?.ap ?? 0)),
          overdueAr: money(kpis?.overdueAr ?? 0),
          overdueAp: money(kpis?.overdueAp ?? 0),
        },
        closeHealth: {
          drafts: kpis?.drafts ?? 0,
          unmatchedBank: kpis?.unreconciled ?? 0,
          openRecs: kpis?.openRecs ?? 0,
          score: Math.max(0, 100 - (kpis?.drafts ?? 0) * 5 - (kpis?.unreconciled ?? 0) * 2 - (kpis?.openRecs ?? 0) * 4),
        },
        anomalies,
        actions,
      };
    });
  }

  async assets(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.assets);
      const page = requestedPage(query);
      const [items, total] = await tx.em.findAndCount(FinFixedAssetRecord, {
        where: { workspaceId },
        order: { createdAt: 'DESC' },
        ...pageWindow(page),
      });
      const totals = (
        await tx.sql.query<{ cost: number; book: number; accumulated: number; active: number }>(
          `SELECT coalesce(sum(cost), 0)::float AS cost,
                  coalesce(sum(book_value) FILTER (WHERE status <> 'disposed'), 0)::float AS book,
                  coalesce(sum(accumulated), 0)::float AS accumulated,
                  count(*) FILTER (WHERE status <> 'disposed')::int AS active
             FROM fin_fixed_assets
            WHERE workspace_id = $1`,
          [workspaceId],
        )
      )[0];
      return {
        currency: scope.settings.baseCurrency,
        items,
        totals: {
          cost: money(totals?.cost ?? 0),
          book: money(totals?.book ?? 0),
          accumulated: money(totals?.accumulated ?? 0),
        },
        summary: { active: totals?.active ?? 0 },
        ...pageFields(total, page),
      };
    });
  }

  async createAsset(actor: Actor, workspaceId: string, body: z.infer<typeof assetBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.assets);
      if (body.salvage >= body.cost) throw new DomainError('FIN_FA_SALVAGE', 'Salvage must be below cost');
      const assetAcct = await accountBy(tx, workspaceId, null, '1500');
      const accumAcct = await accountBy(tx, workspaceId, 'accum_dep', '1590');
      const expAcct = await accountBy(tx, workspaceId, 'dep_expense', '6600');
      const row = tx.em.create(FinFixedAssetRecord, {
        id: randomUUID(),
        organizationId: scope.organizationId,
        workspaceId,
        number: await nextNumber(tx.sql, scope.organizationId, 'fin_fa', { fin_fa: 'FA' }),
        name: body.name,
        category: body.category,
        acquiredOn: body.acquiredOn,
        inServiceOn: body.inServiceOn ?? body.acquiredOn,
        cost: money(body.cost),
        salvage: money(body.salvage),
        usefulLifeMonths: body.usefulLifeMonths,
        method: body.method,
        taxMethod: body.taxMethod,
        taxLifeMonths: body.taxLifeMonths ?? body.usefulLifeMonths,
        accumulated: 0,
        taxAccumulated: 0,
        bookValue: money(body.cost),
        depreciatedThrough: null,
        status: 'active',
        assetAccountId: assetAcct,
        accumAccountId: accumAcct,
        expenseAccountId: expAcct,
        departmentId: null,
        locationId: null,
        sourceAssetId: null,
        disposedOn: null,
        disposalProceeds: null,
        notes: body.notes ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      const cash = await accountBy(tx, workspaceId, 'bank', '1010');
      await this.post(tx, scope, actor, row.acquiredOn, `Capitalize ${row.number} ${row.name}`, SOURCE_TYPES.fixedAsset, row.number, [
        dr(assetAcct, row.cost, row.name),
        cr(cash, row.cost, row.name),
      ]);
      return row;
    });
  }

  async depreciate(actor: Actor, workspaceId: string, body: z.infer<typeof depRunBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.assets);
      const through = monthEnd(body.through ?? todayIso());
      const assets = await tx.em.find(FinFixedAssetRecord, { where: { workspaceId, status: In(['active', 'impaired']) } });
      let posted = 0;
      for (const asset of assets) {
        if (asset.method === 'none') continue;
        const periods = monthEnds(asset.depreciatedThrough, through, asset.inServiceOn);
        let monthIndex = asset.depreciatedThrough ? 1 : 1;
        if (asset.depreciatedThrough) {
          const hist = await tx.em.count(FinFaDepreciationRecord, { where: { assetId: asset.id, book: 'gaap' } });
          monthIndex = hist + 1;
        }
        for (const periodEnd of periods) {
          const amount = depAmount(asset.cost, asset.salvage, asset.usefulLifeMonths, asset.method, asset.bookValue, monthIndex);
          if (amount <= 0) break;
          const taxAmount = depAmount(asset.cost, asset.salvage, asset.taxLifeMonths ?? asset.usefulLifeMonths, asset.taxMethod === 'macrs' ? 'declining_balance' : asset.taxMethod, money(asset.cost - asset.taxAccumulated), monthIndex);
          const opening = asset.bookValue;
          asset.accumulated = money(asset.accumulated + amount);
          asset.taxAccumulated = money(asset.taxAccumulated + taxAmount);
          asset.bookValue = money(asset.cost - asset.accumulated);
          asset.depreciatedThrough = periodEnd;
          asset.updatedAt = new Date();
          const journal = await this.post(tx, scope, actor, periodEnd, `Depreciation ${asset.number} ${periodEnd}`, SOURCE_TYPES.depreciation, `${asset.number}-${periodEnd}`, [
            dr(asset.expenseAccountId!, amount, asset.name),
            cr(asset.accumAccountId!, amount, asset.name),
          ]);
          await tx.em.save(tx.em.create(FinFaDepreciationRecord, {
            id: randomUUID(), workspaceId, assetId: asset.id, periodEnd, book: 'gaap', amount, openingValue: opening, closingValue: asset.bookValue, journalId: journal.id, createdAt: new Date(),
          }));
          await tx.em.save(tx.em.create(FinFaDepreciationRecord, {
            id: randomUUID(), workspaceId, assetId: asset.id, periodEnd, book: 'tax', amount: taxAmount, openingValue: money(asset.cost - asset.taxAccumulated + taxAmount), closingValue: money(asset.cost - asset.taxAccumulated), journalId: null, createdAt: new Date(),
          }));
          posted += 1;
          monthIndex += 1;
        }
        await tx.em.save(asset);
      }
      return { through, posted };
    });
  }

  async disposeAsset(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof assetDisposeBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.assets);
      const asset = await tx.em.findOne(FinFixedAssetRecord, { where: { id, workspaceId } });
      if (!asset) throw new NotFoundError('Fixed asset', id);
      if (asset.status === 'disposed') throw new ConflictError('FIN_FA_DISPOSED', 'This asset is already disposed');
      const cash = await accountBy(tx, workspaceId, 'bank', '1010');
      const gainLoss = money(body.proceeds - asset.bookValue);
      const lines: JournalLineInput[] = [
        dr(cash, body.proceeds, 'Disposal proceeds'),
        dr(asset.accumAccountId!, asset.accumulated, 'Clear accumulated depreciation'),
        cr(asset.assetAccountId!, asset.cost, asset.name),
      ];
      if (gainLoss > 0) lines.push(cr(await accountBy(tx, workspaceId, null, '4900'), gainLoss, 'Gain on disposal'));
      if (gainLoss < 0) lines.push(dr(asset.expenseAccountId!, Math.abs(gainLoss), 'Loss on disposal'));
      if (body.proceeds === 0 && asset.bookValue === 0 && asset.accumulated === 0) {
        throw new DomainError('FIN_FA_EMPTY', 'Nothing to dispose');
      }
      const cleaned = lines.filter((l) => l.debit > 0 || l.credit > 0);
      if (cleaned.length >= 2) {
        await this.post(tx, scope, actor, body.disposedOn, `Dispose ${asset.number}`, SOURCE_TYPES.fixedAsset, `${asset.number}-DISP`, cleaned);
      }
      asset.status = 'disposed';
      asset.disposedOn = body.disposedOn;
      asset.disposalProceeds = money(body.proceeds);
      asset.bookValue = 0;
      asset.updatedAt = new Date();
      await tx.em.save(asset);
      return asset;
    });
  }

  async impairAsset(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof assetImpairBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.assets);
      const asset = await tx.em.findOne(FinFixedAssetRecord, { where: { id, workspaceId } });
      if (!asset) throw new NotFoundError('Fixed asset', id);
      if (asset.status === 'disposed') throw new ConflictError('FIN_FA_DISPOSED', 'Disposed assets cannot be impaired');
      if (body.amount > asset.bookValue) throw new DomainError('FIN_FA_IMPAIR', 'Impairment cannot exceed book value');
      const asOf = body.asOf ?? todayIso();
      await this.post(tx, scope, actor, asOf, `Impair ${asset.number}`, SOURCE_TYPES.fixedAsset, `${asset.number}-IMP`, [
        dr(asset.expenseAccountId!, body.amount, 'Impairment'),
        cr(asset.accumAccountId!, body.amount, 'Impairment'),
      ]);
      asset.accumulated = money(asset.accumulated + body.amount);
      asset.bookValue = money(asset.bookValue - body.amount);
      asset.status = 'impaired';
      asset.updatedAt = new Date();
      await tx.em.save(asset);
      return asset;
    });
  }

  async taxCodes(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.tax);
      const page = requestedPage(query);
      const [items, total] = await tx.em.findAndCount(FinTaxCodeRecord, {
        where: { workspaceId },
        order: { code: 'ASC' },
        ...pageWindow(page),
      });
      return { items, ...pageFields(total, page) };
    });
  }

  async createTaxCode(actor: Actor, workspaceId: string, body: z.infer<typeof taxCodeBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.tax);
      const existing = await tx.em.findOne(FinTaxCodeRecord, { where: { workspaceId, code: body.code } });
      if (existing) throw new ConflictError('FIN_TAX_CODE', 'That tax code already exists');
      const row = tx.em.create(FinTaxCodeRecord, {
        id: randomUUID(), workspaceId, code: body.code, name: body.name, kind: body.kind, rate: body.rate,
        jurisdiction: body.jurisdiction ?? null, recoverable: body.recoverable, reverseCharge: body.reverseCharge,
        isActive: true, createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async taxSettings(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      const settings = await loadTaxSettings(tx.sql, workspaceId, scope.settings.baseCurrency);
      const nexus = await loadTaxNexus(tx.sql, workspaceId);
      return { currency: scope.settings.baseCurrency, settings, nexus };
    });
  }

  async updateTaxSettings(actor: Actor, workspaceId: string, body: z.infer<typeof taxSettingsPatch>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      const settings = await saveTaxSettings(tx.sql, workspaceId, body, scope.settings.baseCurrency);
      return { currency: scope.settings.baseCurrency, settings, nexus: await loadTaxNexus(tx.sql, workspaceId) };
    });
  }

  async saveTaxNexus(actor: Actor, workspaceId: string, body: z.infer<typeof taxNexusBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.tax);
      return upsertNexus(tx.sql, workspaceId, {
        country: body.country, region: body.region, registered: body.registered, taxId: body.taxId ?? null, rate: body.rate,
      });
    });
  }

  async issueEinvoice(actor: Actor, workspaceId: string, invoiceId: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      await applyInvoiceTax(tx.sql, workspaceId, invoiceId, { currency: scope.settings.baseCurrency });
      await issueInvoiceEinvoice(tx.sql, workspaceId, invoiceId);
      const [row] = await tx.sql.query(
        `SELECT id, invoice_number AS number, irn, irn_ack_no AS "ackNo", einvoice_status AS status, einvoice_qr AS qr,
                eway_bill_no AS "ewayBillNo", eway_valid_until::text AS "ewayValidUntil", place_of_supply AS "placeOfSupply"
           FROM crm_invoices WHERE id = $1`,
        [invoiceId],
      );
      return row;
    });
  }

  async taxPreview(actor: Actor, workspaceId: string, query: { periodStart?: string; periodEnd?: string }) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      const periodEnd = query.periodEnd ?? todayIso();
      const periodStart = query.periodStart ?? `${periodEnd.slice(0, 8)}01`;
      const [row] = await tx.sql.query<{ outputTax: number; inputTax: number }>(
        `SELECT
            coalesce((SELECT sum(l.credit - l.debit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
              JOIN fin_accounts a ON a.id = l.account_id AND a.system_key = 'tax_payable'
             WHERE l.workspace_id = $1), 0)::float AS "outputTax",
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
              JOIN fin_accounts a ON a.id = l.account_id AND a.system_key = 'tax_receivable'
             WHERE l.workspace_id = $1), 0)::float AS "inputTax"`,
        [workspaceId, periodStart, periodEnd],
      );
      const outputTax = money(row?.outputTax ?? 0);
      const inputTax = money(row?.inputTax ?? 0);
      const settings = await loadTaxSettings(tx.sql, workspaceId, scope.settings.baseCurrency);
      const localized = await invoiceTaxBoxes(tx.sql, workspaceId, periodStart, periodEnd, inputTax, settings);
      return {
        currency: scope.settings.baseCurrency, periodStart, periodEnd, outputTax, inputTax, netPayable: money(outputTax - inputTax),
        regime: settings.regime, ...localized,
      };
    });
  }

  async fileTaxReturn(actor: Actor, workspaceId: string, body: z.infer<typeof taxReturnBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      const periodEnd = body.periodEnd;
      const periodStart = body.periodStart;
      const [tax] = await tx.sql.query<{ outputTax: number; inputTax: number }>(
        `SELECT
            coalesce((SELECT sum(l.credit - l.debit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
              JOIN fin_accounts a ON a.id = l.account_id AND a.system_key = 'tax_payable'
             WHERE l.workspace_id = $1), 0)::float AS "outputTax",
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
              JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
              JOIN fin_accounts a ON a.id = l.account_id AND a.system_key = 'tax_receivable'
             WHERE l.workspace_id = $1), 0)::float AS "inputTax"`,
        [workspaceId, periodStart, periodEnd],
      );
      const preview = { outputTax: money(tax?.outputTax ?? 0), inputTax: money(tax?.inputTax ?? 0), netPayable: money((tax?.outputTax ?? 0) - (tax?.inputTax ?? 0)) };
      const settings = await loadTaxSettings(tx.sql, workspaceId, scope.settings.baseCurrency);
      const localized = await invoiceTaxBoxes(tx.sql, workspaceId, periodStart, periodEnd, preview.inputTax, settings);
      const existing = await tx.em.findOne(FinTaxReturnRecord, { where: { workspaceId, periodStart: body.periodStart, periodEnd: body.periodEnd } });
      if (existing?.status === 'filed') throw new ConflictError('FIN_TAX_FILED', 'This period is already filed');
      const row = existing ?? tx.em.create(FinTaxReturnRecord, {
        id: randomUUID(), organizationId: scope.organizationId, workspaceId,
        number: await nextNumber(tx.sql, scope.organizationId, 'fin_tax', { fin_tax: 'TAX' }),
        periodStart: body.periodStart, periodEnd: body.periodEnd, createdAt: new Date(),
        outputTax: 0, inputTax: 0, netPayable: 0, status: 'draft', filedAt: null, filedBy: null, notes: null,
        regime: settings.regime, boxes: {}, invoiceOutput: null, invoiceInput: null,
      });
      row.outputTax = preview.outputTax;
      row.inputTax = preview.inputTax;
      row.netPayable = preview.netPayable;
      row.status = 'filed';
      row.filedAt = new Date();
      row.filedBy = actor.userId;
      row.notes = body.notes ?? null;
      row.regime = settings.regime;
      row.boxes = localized.boxes;
      row.invoiceOutput = localized.invoiceOutput;
      row.invoiceInput = localized.invoiceInput;
      await tx.em.save(row);
      return row;
    });
  }

  async taxReturns(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.tax);
      const page = requestedPage(query);
      const [items, total] = await tx.em.findAndCount(FinTaxReturnRecord, {
        where: { workspaceId },
        order: { periodEnd: 'DESC' },
        ...pageWindow(page),
      });
      return { currency: scope.settings.baseCurrency, items, ...pageFields(total, page) };
    });
  }

  async recs(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.recs);
      const page = requestedPage(query);
      const summary = (
        await tx.sql.query<{ total: number; open: number; certified: number; unexplained: number }>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE status <> 'certified')::int AS open,
                  count(*) FILTER (WHERE status = 'certified')::int AS certified,
                  coalesce(sum(abs(difference)) FILTER (WHERE status <> 'certified'), 0)::float AS unexplained
             FROM fin_account_recs
            WHERE workspace_id = $1`,
          [workspaceId],
        )
      )[0];
      const total = summary?.total ?? 0;
      const items = await tx.sql.query(
        `SELECT r.id, r.account_id AS "accountId", a.code, a.name, r.period_end::text AS "periodEnd",
                r.gl_balance::float AS "glBalance", r.support_balance::float AS "supportBalance", r.difference::float AS difference,
                r.risk, r.status, r.notes
           FROM fin_account_recs r JOIN fin_accounts a ON a.id = r.account_id
          WHERE r.workspace_id = $1
          ORDER BY r.period_end DESC, a.code
          ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency,
        items,
        summary: { open: summary?.open ?? 0, certified: summary?.certified ?? 0, unexplained: money(summary?.unexplained ?? 0) },
        ...pageFields(total, page),
      };
    });
  }

  async openRec(actor: Actor, workspaceId: string, body: z.infer<typeof recOpenBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.recs);
      const existing = await tx.em.findOne(FinAccountRecRecord, { where: { workspaceId, accountId: body.accountId, periodEnd: body.periodEnd } });
      if (existing) return existing;
      const balance = await glBalance(tx, workspaceId, body.accountId, body.periodEnd);
      const risk = Math.abs(balance) > 100000 ? 'high' : Math.abs(balance) > 10000 ? 'medium' : 'low';
      const row = tx.em.create(FinAccountRecRecord, {
        id: randomUUID(), workspaceId, accountId: body.accountId, periodEnd: body.periodEnd,
        glBalance: balance, supportBalance: 0, difference: balance, risk, status: 'open',
        preparerId: actor.userId, reviewerId: null, certifiedAt: null, notes: null, createdAt: new Date(), updatedAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async prepareRec(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof recPrepareBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.recs);
      const rec = await tx.em.findOne(FinAccountRecRecord, { where: { id, workspaceId } });
      if (!rec) throw new NotFoundError('Reconciliation', id);
      await tx.em.delete(FinAccountRecItemRecord, { recId: id });
      const items = body.items.map((item) => tx.em.create(FinAccountRecItemRecord, {
        id: randomUUID(), recId: id, description: item.description, amount: money(item.amount), itemDate: item.itemDate ?? null, cleared: false,
      }));
      if (items.length) await tx.em.save(items);
      rec.supportBalance = money(items.reduce((s, i) => s + i.amount, 0));
      rec.difference = money(rec.glBalance - rec.supportBalance);
      rec.status = 'prepared';
      rec.preparerId = actor.userId;
      rec.notes = body.notes ?? rec.notes;
      rec.updatedAt = new Date();
      await tx.em.save(rec);
      return rec;
    });
  }

  async certifyRec(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.recs);
      const rec = await tx.em.findOne(FinAccountRecRecord, { where: { id, workspaceId } });
      if (!rec) throw new NotFoundError('Reconciliation', id);
      if (Math.abs(rec.difference) > 0.009) throw new DomainError('FIN_REC_DIFF', 'Clear the difference before certifying');
      rec.status = 'certified';
      rec.reviewerId = actor.userId;
      rec.certifiedAt = new Date();
      rec.updatedAt = new Date();
      await tx.em.save(rec);
      return rec;
    });
  }

  async allocations(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.allocations);
      const page = requestedPage(query);
      const [rules, total] = await tx.em.findAndCount(FinAllocationRuleRecord, {
        where: { workspaceId },
        order: { name: 'ASC' },
        ...pageWindow(page),
      });
      const targets = rules.length ? await tx.em.find(FinAllocationTargetRecord, { where: { ruleId: In(rules.map((r) => r.id)) } }) : [];
      const runs = rules.length
        ? await tx.sql.query<{ ruleId: string; periodEnd: string; amount: number; journalId: string | null; journalNumber: string | null }>(
          `SELECT r.rule_id AS "ruleId", r.period_end::text AS "periodEnd", r.amount::float AS amount,
                  r.journal_id AS "journalId", e.number AS "journalNumber"
             FROM fin_allocation_runs r
             LEFT JOIN fin_journal_entries e ON e.id = r.journal_id
            WHERE r.workspace_id = $1 AND r.rule_id = ANY($2::uuid[])
            ORDER BY r.period_end DESC`,
          [workspaceId, rules.map((rule) => rule.id)],
        )
        : [];
      return {
        items: rules.map((rule) => ({ ...rule, targets: targets.filter((t) => t.ruleId === rule.id), runs: runs.filter((run) => run.ruleId === rule.id) })),
        ...pageFields(total, page),
      };
    });
  }

  async createAllocation(actor: Actor, workspaceId: string, body: z.infer<typeof allocationBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.allocations);
      if (body.basis === 'percent') {
        const total = money(body.targets.reduce((s, t) => s + t.percent, 0));
        if (Math.abs(total - 100) > 0.01) throw new DomainError('FIN_ALLOC_PCT', 'Percent targets must add up to 100');
      }
      const rule = tx.em.create(FinAllocationRuleRecord, {
        id: randomUUID(), workspaceId, name: body.name, sourceAccountId: body.sourceAccountId,
        sourceDepartmentId: body.sourceDepartmentId ?? null, basis: body.basis, isActive: true,
        createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(),
      });
      await tx.em.save(rule);
      const share = body.basis === 'percent' ? null : money(100 / body.targets.length);
      await tx.em.save(body.targets.map((t) => tx.em.create(FinAllocationTargetRecord, {
        id: randomUUID(), ruleId: rule.id, accountId: t.accountId, departmentId: t.departmentId ?? null, percent: share ?? t.percent,
      })));
      return rule;
    });
  }

  async runAllocation(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof allocationRunBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.allocations);
      const rule = await tx.em.findOne(FinAllocationRuleRecord, { where: { id, workspaceId } });
      if (!rule) throw new NotFoundError('Allocation rule', id);
      const existing = await tx.em.findOne(FinAllocationRunRecord, { where: { ruleId: id, periodEnd: body.periodEnd } });
      if (existing) throw new ConflictError('FIN_ALLOC_RUN', 'This rule already ran for that period');
      const amount = Math.abs(await glBalance(tx, workspaceId, rule.sourceAccountId, body.periodEnd));
      if (amount <= 0) throw new DomainError('FIN_ALLOC_ZERO', 'The source account has no balance to allocate');
      const targets = await tx.em.find(FinAllocationTargetRecord, { where: { ruleId: id } });
      const lines: JournalLineInput[] = [cr(rule.sourceAccountId, amount, rule.name)];
      let allocated = 0;
      targets.forEach((t, i) => {
        const share = i === targets.length - 1 ? money(amount - allocated) : money(amount * t.percent / 100);
        allocated = money(allocated + share);
        lines.push({ accountId: t.accountId, debit: share, credit: 0, description: rule.name, departmentId: t.departmentId });
      });
      const journal = await this.post(tx, scope, actor, body.periodEnd, `Allocation ${rule.name}`, SOURCE_TYPES.allocation, `${rule.name}-${body.periodEnd}`, lines);
      const run = tx.em.create(FinAllocationRunRecord, {
        id: randomUUID(), workspaceId, ruleId: id, periodEnd: body.periodEnd, amount, journalId: journal.id, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(run);
      return run;
    });
  }

  async schedules(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.schedules);
      const page = requestedPage(query);
      const [items, total] = await tx.em.findAndCount(FinScheduleRecord, {
        where: { workspaceId },
        order: { createdAt: 'DESC' },
        ...pageWindow(page),
      });
      const summary = (
        await tx.sql.query<{ active: number; remaining: number }>(
          `SELECT count(*) FILTER (WHERE status = 'active')::int AS active,
                  coalesce(sum(remaining), 0)::float AS remaining
             FROM fin_schedules
            WHERE workspace_id = $1`,
          [workspaceId],
        )
      )[0];
      const progress = items.length
        ? await tx.sql.query<{ scheduleId: string; posted: number; total: number }>(
          `SELECT schedule_id AS "scheduleId",
                  count(*) FILTER (WHERE posted_at IS NOT NULL)::int AS posted,
                  count(*)::int AS total
             FROM fin_schedule_lines
            WHERE schedule_id = ANY($1::uuid[])
            GROUP BY schedule_id`,
          [items.map((row) => row.id)],
        )
        : [];
      const byId = new Map(progress.map((row) => [row.scheduleId, row]));
      return {
        currency: scope.settings.baseCurrency,
        items: items.map((row) => ({ ...row, postedPeriods: byId.get(row.id)?.posted ?? 0, totalPeriods: byId.get(row.id)?.total ?? row.periods })),
        summary: { active: summary?.active ?? 0, remaining: money(summary?.remaining ?? 0) },
        ...pageFields(total, page),
      };
    });
  }

  async createSchedule(actor: Actor, workspaceId: string, body: z.infer<typeof scheduleBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.schedules);
      const row = tx.em.create(FinScheduleRecord, {
        id: randomUUID(), workspaceId, organizationId: scope.organizationId,
        number: await nextNumber(tx.sql, scope.organizationId, 'fin_sch', { fin_sch: 'SCH' }),
        kind: body.kind, name: body.name, startOn: body.startOn, periods: body.periods,
        amount: money(body.amount), remaining: money(body.amount),
        debitAccountId: body.debitAccountId, creditAccountId: body.creditAccountId,
        status: 'active', createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(),
      });
      await tx.em.save(row);
      const monthly = money(body.amount / body.periods);
      const lines: FinScheduleLineRecord[] = [];
      let remaining = money(body.amount);
      for (let i = 0; i < body.periods; i += 1) {
        const amount = i === body.periods - 1 ? remaining : monthly;
        remaining = money(remaining - amount);
        lines.push(tx.em.create(FinScheduleLineRecord, {
          id: randomUUID(), scheduleId: row.id, periodEnd: addMonthsEnd(body.startOn, i), amount, journalId: null, postedAt: null,
        }));
      }
      await tx.em.save(lines);
      return row;
    });
  }

  async runSchedules(actor: Actor, workspaceId: string, body: z.infer<typeof scheduleRunBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.schedules);
      const through = body.through ?? todayIso();
      const schedules = await tx.em.find(FinScheduleRecord, { where: { workspaceId, status: 'active' } });
      let posted = 0;
      for (const schedule of schedules) {
        const lines = await tx.em.find(FinScheduleLineRecord, { where: { scheduleId: schedule.id }, order: { periodEnd: 'ASC' } });
        for (const line of lines) {
          if (line.postedAt || line.periodEnd > through) continue;
          const journal = await this.post(tx, scope, actor, line.periodEnd, `${schedule.kind} ${schedule.number}`, SOURCE_TYPES.schedule, `${schedule.number}-${line.periodEnd}`, [
            dr(schedule.debitAccountId, line.amount, schedule.name),
            cr(schedule.creditAccountId, line.amount, schedule.name),
          ]);
          line.journalId = journal.id;
          line.postedAt = new Date();
          schedule.remaining = money(schedule.remaining - line.amount);
          await tx.em.save(line);
          posted += 1;
        }
        if (schedule.remaining <= 0) schedule.status = 'complete';
        schedule.updatedAt = new Date();
        await tx.em.save(schedule);
      }
      return { posted };
    });
  }

  async approvals(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.approvals);
      const page = requestedPage(query);
      const summary = (
        await tx.sql.query<{ total: number; pending: number; approved: number; rejected: number }>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE status = 'pending')::int AS pending,
                  count(*) FILTER (WHERE status = 'approved')::int AS approved,
                  count(*) FILTER (WHERE status = 'rejected')::int AS rejected
             FROM fin_journal_approvals
            WHERE workspace_id = $1`,
          [workspaceId],
        )
      )[0];
      const total = summary?.total ?? 0;
      const items = await tx.sql.query(
        `SELECT a.id, a.journal_id AS "journalId", e.number, e.entry_date::text AS "entryDate", e.memo, e.total::float AS total,
                a.status, a.reason, a.created_at AS "createdAt"
           FROM fin_journal_approvals a JOIN fin_journal_entries e ON e.id = a.journal_id
          WHERE a.workspace_id = $1
          ORDER BY a.created_at DESC
          ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        items,
        summary: { pending: summary?.pending ?? 0, approved: summary?.approved ?? 0, rejected: summary?.rejected ?? 0 },
        ...pageFields(total, page),
      };
    });
  }

  async decideApproval(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof approvalDecisionBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.approvals);
      const row = await tx.em.findOne(FinJournalApprovalRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Journal approval', id);
      if (row.status !== 'pending') throw new ConflictError('FIN_APPR_DONE', 'This approval is already decided');
      row.status = body.decision;
      row.decidedBy = actor.userId;
      row.decidedAt = new Date();
      row.reason = body.reason ?? null;
      await tx.em.save(row);
      if (body.decision === 'approved') {
        const entry = await tx.sql.query<{ entryDate: string; status: string }>(
          `SELECT entry_date::text AS "entryDate", status FROM fin_journal_entries WHERE id = $1`,
          [row.journalId],
        );
        if (entry[0]?.status === 'draft') {
          assertOpenPeriod(entry[0].entryDate, scope.settings.lockDate);
          const lines = await tx.sql.query<{ accountId: string; debit: number; credit: number }>(
            `SELECT account_id AS "accountId", debit::float AS debit, credit::float AS credit FROM fin_journal_lines WHERE entry_id = $1`,
            [row.journalId],
          );
          await assertBudgetControl(tx.sql, workspaceId, lines);
          await tx.sql.query(
            `UPDATE fin_journal_entries SET status = 'posted', posted_by = $2, posted_at = now(), updated_at = now() WHERE id = $1`,
            [row.journalId, actor.userId],
          );
        }
      }
      return row;
    });
  }

  async yearEndPreview(actor: Actor, workspaceId: string, fiscalYear: number) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.yearEnd);
      const startMonth = scope.settings.fiscalYearStartMonth;
      const start = `${fiscalYear}-${String(startMonth).padStart(2, '0')}-01`;
      const endMonth = startMonth === 1 ? 12 : startMonth - 1;
      const endYear = startMonth === 1 ? fiscalYear : fiscalYear + 1;
      const end = lastDay(endYear, endMonth);
      const [row] = await tx.sql.query<{ revenue: number; expenses: number }>(
        `SELECT
            coalesce(sum(CASE WHEN a.account_type = 'revenue' THEN l.credit - l.debit ELSE 0 END), 0)::float AS revenue,
            coalesce(sum(CASE WHEN a.account_type = 'expense' THEN l.debit - l.credit ELSE 0 END), 0)::float AS expenses
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
           JOIN fin_accounts a ON a.id = l.account_id
          WHERE l.workspace_id = $1`,
        [workspaceId, start, end],
      );
      const existing = await tx.em.findOne(FinYearEndRunRecord, { where: { workspaceId, fiscalYear } });
      return {
        currency: scope.settings.baseCurrency, fiscalYear, start, end,
        revenue: money(row?.revenue ?? 0), expenses: money(row?.expenses ?? 0),
        netIncome: money((row?.revenue ?? 0) - (row?.expenses ?? 0)),
        closed: !!existing, journalId: existing?.journalId ?? null,
      };
    });
  }

  async runYearEnd(actor: Actor, workspaceId: string, body: z.infer<typeof yearEndBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.yearEnd);
      const existing = await tx.em.findOne(FinYearEndRunRecord, { where: { workspaceId, fiscalYear: body.fiscalYear } });
      if (existing) throw new ConflictError('FIN_YE_DONE', 'This fiscal year is already closed');
      const startMonth = scope.settings.fiscalYearStartMonth;
      const start = `${body.fiscalYear}-${String(startMonth).padStart(2, '0')}-01`;
      const endMonth = startMonth === 1 ? 12 : startMonth - 1;
      const endYear = startMonth === 1 ? body.fiscalYear : body.fiscalYear + 1;
      const end = lastDay(endYear, endMonth);
      const [totals] = await tx.sql.query<{ revenue: number; expenses: number }>(
        `SELECT
            coalesce(sum(CASE WHEN a.account_type = 'revenue' THEN l.credit - l.debit ELSE 0 END), 0)::float AS revenue,
            coalesce(sum(CASE WHEN a.account_type = 'expense' THEN l.debit - l.credit ELSE 0 END), 0)::float AS expenses
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
           JOIN fin_accounts a ON a.id = l.account_id
          WHERE l.workspace_id = $1`,
        [workspaceId, start, end],
      );
      const preview = {
        currency: scope.settings.baseCurrency, fiscalYear: body.fiscalYear, start, end,
        revenue: money(totals?.revenue ?? 0), expenses: money(totals?.expenses ?? 0),
        netIncome: money((totals?.revenue ?? 0) - (totals?.expenses ?? 0)),
      };
      const accounts = await tx.sql.query<{ id: string; accountType: string; balance: number }>(
        `SELECT a.id, a.account_type AS "accountType",
                coalesce(sum(CASE WHEN a.account_type = 'revenue' THEN l.credit - l.debit ELSE l.debit - l.credit END), 0)::float AS balance
           FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
           LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
          WHERE a.workspace_id = $1 AND a.account_type IN ('revenue','expense')
          GROUP BY a.id, a.account_type`,
        [workspaceId, preview.start, preview.end],
      );
      const retained = await accountBy(tx, workspaceId, 'retained_earnings', '3100');
      const lines: JournalLineInput[] = [];
      for (const a of accounts) {
        if (Math.abs(a.balance) < 0.005) continue;
        if (a.accountType === 'revenue') lines.push(a.balance >= 0 ? dr(a.id, a.balance) : cr(a.id, Math.abs(a.balance)));
        else lines.push(a.balance >= 0 ? cr(a.id, a.balance) : dr(a.id, Math.abs(a.balance)));
      }
      if (preview.netIncome >= 0) lines.push(cr(retained, preview.netIncome, 'Net income to retained earnings'));
      else lines.push(dr(retained, Math.abs(preview.netIncome), 'Net loss to retained earnings'));
      if (lines.length < 2) throw new DomainError('FIN_YE_EMPTY', 'There is no profit or loss to close');
      const journal = await this.post(tx, scope, actor, preview.end, `Year-end close FY${body.fiscalYear}`, SOURCE_TYPES.yearEnd, `FY${body.fiscalYear}`, lines);
      const run = tx.em.create(FinYearEndRunRecord, {
        id: randomUUID(), workspaceId, fiscalYear: body.fiscalYear, netIncome: preview.netIncome, journalId: journal.id, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(run);
      return { ...preview, closed: true, journalId: journal.id, journalNumber: journal.number };
    });
  }

  async flux(actor: Actor, workspaceId: string, query: z.infer<typeof fluxQuery>) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.flux);
      const periodEnd = query.periodEnd ?? monthEnd(todayIso());
      const [y, m] = periodEnd.split('-').map(Number) as [number, number];
      const currentStart = `${y}-${String(m).padStart(2, '0')}-01`;
      const priorEnd = query.basis === 'prior_year' ? `${y - 1}-${String(m).padStart(2, '0')}-${periodEnd.slice(8)}` : lastDay(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1);
      const priorStart = query.basis === 'prior_year' ? `${y - 1}-${String(m).padStart(2, '0')}-01` : `${priorEnd.slice(0, 8)}01`;
      const rows = await tx.sql.query<{
        id: string; code: string; name: string; accountType: string; current: number; prior: number; explanation: string | null;
      }>(
        `SELECT a.id, a.code, a.name, a.account_type AS "accountType",
                coalesce(sum(CASE WHEN e.entry_date BETWEEN $2 AND $3 THEN CASE WHEN a.account_type IN ('asset','expense') THEN l.debit - l.credit ELSE l.credit - l.debit END ELSE 0 END), 0)::float AS current,
                coalesce(sum(CASE WHEN e.entry_date BETWEEN $4 AND $5 THEN CASE WHEN a.account_type IN ('asset','expense') THEN l.debit - l.credit ELSE l.credit - l.debit END ELSE 0 END), 0)::float AS prior,
                n.explanation
           FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
           LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
           LEFT JOIN fin_flux_notes n ON n.account_id = a.id AND n.workspace_id = a.workspace_id AND n.period_end = $3 AND n.basis = $6
          WHERE a.workspace_id = $1 AND a.account_type IN ('revenue','expense')
          GROUP BY a.id, n.explanation
          HAVING abs(coalesce(sum(CASE WHEN e.entry_date BETWEEN $2 AND $3 THEN l.debit - l.credit ELSE 0 END), 0))
               + abs(coalesce(sum(CASE WHEN e.entry_date BETWEEN $4 AND $5 THEN l.debit - l.credit ELSE 0 END), 0)) > 0
          ORDER BY abs(
            coalesce(sum(CASE WHEN e.entry_date BETWEEN $2 AND $3 THEN l.debit - l.credit ELSE 0 END), 0)
            - coalesce(sum(CASE WHEN e.entry_date BETWEEN $4 AND $5 THEN l.debit - l.credit ELSE 0 END), 0)
          ) DESC`,
        [workspaceId, currentStart, periodEnd, priorStart, priorEnd, query.basis],
      );
      return {
        currency: scope.settings.baseCurrency, periodEnd, basis: query.basis, currentStart, priorStart, priorEnd,
        items: rows.map((r) => ({ ...r, current: money(r.current), prior: money(r.prior), variance: money(r.current - r.prior) })),
      };
    });
  }

  async saveFluxNote(actor: Actor, workspaceId: string, body: z.infer<typeof fluxNoteBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.flux);
      let row = await tx.em.findOne(FinFluxNoteRecord, { where: { workspaceId, accountId: body.accountId, periodEnd: body.periodEnd, basis: body.basis } });
      const varianceRows = await tx.sql.query<{ variance: number }>(
        `SELECT (
            coalesce(sum(CASE WHEN e.entry_date BETWEEN date_trunc('month', $3::date)::date AND $3::date THEN l.debit - l.credit ELSE 0 END), 0)
            - coalesce(sum(CASE WHEN e.entry_date BETWEEN (date_trunc('month', $3::date) - interval '1 month')::date AND (date_trunc('month', $3::date) - interval '1 day')::date THEN l.debit - l.credit ELSE 0 END), 0)
          )::float AS variance
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
          WHERE l.workspace_id = $1 AND l.account_id = $2`,
        [workspaceId, body.accountId, body.periodEnd],
      );
      const variance = money(varianceRows[0]?.variance ?? 0);
      if (!row) {
        row = tx.em.create(FinFluxNoteRecord, {
          id: randomUUID(), workspaceId, accountId: body.accountId, periodEnd: body.periodEnd, basis: body.basis,
          variance, explanation: body.explanation, createdBy: actor.userId, createdAt: new Date(),
        });
      } else {
        row.explanation = body.explanation;
        row.variance = variance;
      }
      await tx.em.save(row);
      return row;
    });
  }

  async credit(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.credit);
      const page = requestedPage(query);
      const from = `FROM crm_companies c
           LEFT JOIN fin_credit_limits l ON l.company_id = c.id AND l.workspace_id = c.workspace_id
           LEFT JOIN sls_customer_terms t ON t.company_id = c.id AND t.workspace_id = c.workspace_id
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`;
      const summary = (
        await tx.sql.query<{ total: number; holds: number; overdue: number }>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE coalesce(t.credit_hold, l.hold, false))::int AS holds,
                  coalesce(sum(coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = c.id AND v.status = 'sent' AND v.due_on < current_date AND v.deleted_at IS NULL), 0)), 0)::float AS overdue
             ${from}`,
          [workspaceId],
        )
      )[0];
      const total = summary?.total ?? 0;
      const items = await tx.sql.query(
        `SELECT c.id AS "companyId", c.name,
                coalesce(t.credit_limit, l.credit_limit, 0)::float AS "creditLimit",
                coalesce(t.credit_hold, l.hold, false) AS hold, coalesce(l.risk_score, 50) AS "riskScore",
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = c.id AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS outstanding,
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = c.id AND v.status = 'sent' AND v.due_on < current_date AND v.deleted_at IS NULL), 0)::float AS overdue
           ${from}
          ORDER BY overdue DESC, outstanding DESC
          ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency,
        items,
        summary: { holds: summary?.holds ?? 0, overdue: money(summary?.overdue ?? 0) },
        ...pageFields(total, page),
      };
    });
  }

  async saveCredit(actor: Actor, workspaceId: string, body: z.infer<typeof creditBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.credit);
      let row = await tx.em.findOne(FinCreditLimitRecord, { where: { workspaceId, companyId: body.companyId } });
      if (!row) {
        row = tx.em.create(FinCreditLimitRecord, {
          id: randomUUID(), workspaceId, companyId: body.companyId, creditLimit: money(body.creditLimit),
          hold: body.hold ?? false, riskScore: body.riskScore ?? 50, notes: body.notes ?? null, updatedBy: actor.userId, updatedAt: new Date(),
        });
      } else {
        row.creditLimit = money(body.creditLimit);
        if (body.hold !== undefined) row.hold = body.hold;
        if (body.riskScore !== undefined) row.riskScore = body.riskScore;
        if (body.notes !== undefined) row.notes = body.notes ?? null;
        row.updatedBy = actor.userId;
        row.updatedAt = new Date();
      }
      await tx.em.save(row);
      await tx.sql.query(
        `INSERT INTO sls_customer_terms (company_id, workspace_id, credit_limit, credit_hold, hold_reason, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6, now())
         ON CONFLICT (company_id) DO UPDATE SET
           credit_limit = EXCLUDED.credit_limit,
           credit_hold = EXCLUDED.credit_hold,
           hold_reason = EXCLUDED.hold_reason,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [body.companyId, workspaceId, money(body.creditLimit), row.hold, row.hold ? (body.notes?.trim() || 'Set from finance credit') : null, actor.userId],
      );
      return row;
    });
  }

  async runDunning(actor: Actor, workspaceId: string, body: z.infer<typeof dunningBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.credit);
      const settings = await this.settingsOf(tx, scope);
      const asOf = body.asOf ?? todayIso();
      const invoices = await tx.sql.query<{ id: string; companyId: string | null; amount: number; days: number }>(
        `SELECT id, company_id AS "companyId", (amount - amount_paid)::float AS amount, ($2::date - due_on)::int AS days
           FROM crm_invoices
          WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL AND due_on < $2::date AND amount > amount_paid`,
        [workspaceId, asOf],
      );
      const run = tx.em.create(FinDunningRunRecord, { id: randomUUID(), workspaceId, asOf, notices: invoices.length, createdBy: actor.userId, createdAt: new Date() });
      await tx.em.save(run);
      const days = settings.dunningDays;
      const notices = invoices.map((inv) => {
        const level = inv.days >= (days[2] ?? 45) ? 4 : inv.days >= (days[1] ?? 21) ? 3 : inv.days >= (days[0] ?? 7) ? 2 : 1;
        return tx.em.create(FinDunningNoticeRecord, {
          id: randomUUID(), runId: run.id, workspaceId, invoiceId: inv.id, companyId: inv.companyId,
          level, amount: money(inv.amount), daysOverdue: inv.days, status: 'queued',
        });
      });
      if (notices.length) await tx.em.save(notices);
      return { ...run, items: notices };
    });
  }

  async dunning(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.credit);
      const page = requestedPage(query);
      const runs = await tx.em.find(FinDunningRunRecord, { where: { workspaceId }, order: { createdAt: 'DESC' }, take: 20 });
      const counted = runs[0]
        ? (
            await tx.sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM fin_dunning_notices WHERE run_id = $1`, [runs[0].id])
          )[0]?.n ?? 0
        : 0;
      const notices = runs[0]
        ? await tx.sql.query(
          `SELECT n.id, n.invoice_id AS "invoiceId", n.company_id AS "companyId", n.level, n.amount::float AS amount,
                  n.days_overdue AS "daysOverdue", n.status, v.invoice_number AS number, c.name AS company
             FROM fin_dunning_notices n
             JOIN crm_invoices v ON v.id = n.invoice_id
             LEFT JOIN crm_companies c ON c.id = n.company_id
            WHERE n.run_id = $1
            ORDER BY n.days_overdue DESC
            ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
          page ? [runs[0].id, page.pageSize, page.offset] : [runs[0].id],
        )
        : [];
      return { runs, notices, ...pageFields(counted, page) };
    });
  }

  async treasury(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.treasury);
      const accounts = await tx.sql.query(
        `SELECT a.id, a.code, a.name, a.currency,
                coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE l.debit - l.credit END), 0)::float AS balance
           FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
           LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
          WHERE a.workspace_id = $1 AND a.account_type = 'asset' AND a.subtype IN ('cash','bank')
          GROUP BY a.id ORDER BY a.code`,
        [workspaceId],
      );
      const upcoming = await tx.sql.query(
        `SELECT 'receivable' AS kind, id, invoice_number AS ref, due_on::text AS date, (amount - amount_paid)::float AS amount
           FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL AND amount > amount_paid
         UNION ALL
         SELECT 'payable', id, number, due_date::text, (total - amount_paid)::float
           FROM scm_vendor_invoices WHERE workspace_id = $1 AND status IN ('approved','partially_paid','on_hold') AND total > amount_paid
         ORDER BY 4 NULLS LAST LIMIT 40`,
        [workspaceId],
      );
      const paymentRuns = await tx.sql.query(
        `SELECT id, number, status, pay_date::text AS "payDate", total::float AS total, invoice_count AS "invoiceCount"
           FROM scm_payment_runs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 12`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, accounts, upcoming, paymentRuns };
    });
  }

  async leases(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.leases);
      const page = requestedPage(query);
      const [items, total] = await tx.em.findAndCount(FinLeaseRecord, {
        where: { workspaceId },
        order: { createdAt: 'DESC' },
        ...pageWindow(page),
      });
      const summary = (
        await tx.sql.query<{ active: number; rou: number; liability: number }>(
          `SELECT count(*) FILTER (WHERE status = 'active')::int AS active,
                  coalesce(sum(rou_asset - accum_dep) FILTER (WHERE status = 'active'), 0)::float AS rou,
                  coalesce(sum(liability) FILTER (WHERE status = 'active'), 0)::float AS liability
             FROM fin_leases
            WHERE workspace_id = $1`,
          [workspaceId],
        )
      )[0];
      return {
        currency: scope.settings.baseCurrency,
        items,
        summary: { active: summary?.active ?? 0, rou: money(summary?.rou ?? 0), liability: money(summary?.liability ?? 0) },
        ...pageFields(total, page),
      };
    });
  }

  async createLease(actor: Actor, workspaceId: string, body: z.infer<typeof leaseBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.leases);
      const pv = leasePv(body.payment, body.discountRate, body.termMonths);
      const row = tx.em.create(FinLeaseRecord, {
        id: randomUUID(), organizationId: scope.organizationId, workspaceId,
        number: await nextNumber(tx.sql, scope.organizationId, 'fin_lease', { fin_lease: 'LS' }),
        name: body.name, lessor: body.lessor ?? null, startOn: body.startOn, termMonths: body.termMonths,
        payment: money(body.payment), discountRate: body.discountRate, rouAsset: pv, liability: pv, accumDep: 0,
        status: 'active', createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(),
      });
      await tx.em.save(row);
      const rou = await accountBy(tx, workspaceId, 'rou_asset', '1510');
      const liability = await accountBy(tx, workspaceId, 'lease_liability', '2550');
      await this.post(tx, scope, actor, body.startOn, `Commence lease ${row.number}`, SOURCE_TYPES.lease, row.number, [
        dr(rou, pv, row.name), cr(liability, pv, row.name),
      ]);
      return row;
    });
  }

  async runLeases(actor: Actor, workspaceId: string, body: z.infer<typeof leaseRunBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.leases);
      const through = monthEnd(body.through ?? todayIso());
      const leases = await tx.em.find(FinLeaseRecord, { where: { workspaceId, status: 'active' } });
      const rou = await accountBy(tx, workspaceId, 'rou_asset', '1510');
      const rouAccum = await accountBy(tx, workspaceId, 'rou_accum', '1519');
      const liabilityAcct = await accountBy(tx, workspaceId, 'lease_liability', '2550');
      const interestAcct = await accountBy(tx, workspaceId, 'lease_interest', '6610');
      const depAcct = await accountBy(tx, workspaceId, 'dep_expense', '6600');
      const cash = await accountBy(tx, workspaceId, 'bank', '1010');
      let posted = 0;
      for (const lease of leases) {
        const done = await tx.em.count(FinLeasePeriodRecord, { where: { leaseId: lease.id } });
        const last = done ? (await tx.em.find(FinLeasePeriodRecord, { where: { leaseId: lease.id }, order: { periodEnd: 'DESC' }, take: 1 }))[0]?.periodEnd ?? null : null;
        const periods = monthEnds(last, through, lease.startOn).slice(0, Math.max(0, lease.termMonths - done));
        for (const periodEnd of periods) {
          const interest = money(lease.liability * (lease.discountRate / 100 / 12));
          const principal = money(Math.min(lease.liability, lease.payment - interest));
          const depreciation = money(lease.rouAsset / lease.termMonths);
          lease.liability = money(Math.max(0, lease.liability - principal));
          lease.accumDep = money(lease.accumDep + depreciation);
          const journal = await this.post(tx, scope, actor, periodEnd, `Lease ${lease.number} ${periodEnd}`, SOURCE_TYPES.lease, `${lease.number}-${periodEnd}`, [
            dr(interestAcct, interest, 'Lease interest'),
            dr(liabilityAcct, principal, 'Lease principal'),
            cr(cash, money(interest + principal), 'Lease payment'),
            dr(depAcct, depreciation, 'ROU depreciation'),
            cr(rouAccum, depreciation, 'ROU depreciation'),
          ].filter((l) => l.debit > 0 || l.credit > 0));
          await tx.em.save(tx.em.create(FinLeasePeriodRecord, {
            id: randomUUID(), leaseId: lease.id, periodEnd, interest, principal, depreciation, liabilityAfter: lease.liability, journalId: journal.id,
          }));
          posted += 1;
        }
        if (lease.liability <= 0.009) lease.status = 'ended';
        lease.updatedAt = new Date();
        await tx.em.save(lease);
        void rou;
      }
      return { posted };
    });
  }

  async provisionPreview(actor: Actor, workspaceId: string, query: z.infer<typeof provisionBody>) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.provisions);
      const asOf = query.asOf ?? todayIso();
      const [row] = await tx.sql.query<{ current: number; d30: number; d60: number; d90: number; older: number }>(
        `SELECT
            coalesce(sum(CASE WHEN due_on >= $2::date THEN amount - amount_paid ELSE 0 END), 0)::float AS current,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 1 AND 30 THEN amount - amount_paid ELSE 0 END), 0)::float AS d30,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 31 AND 60 THEN amount - amount_paid ELSE 0 END), 0)::float AS d60,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 61 AND 90 THEN amount - amount_paid ELSE 0 END), 0)::float AS d90,
            coalesce(sum(CASE WHEN $2::date - due_on > 90 THEN amount - amount_paid ELSE 0 END), 0)::float AS older
           FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL`,
        [workspaceId, asOf],
      );
      const aging = {
        current: money((row?.current ?? 0) * 0.01),
        d30: money((row?.d30 ?? 0) * 0.05),
        d60: money((row?.d60 ?? 0) * 0.15),
        d90: money((row?.d90 ?? 0) * 0.4),
        older: money((row?.older ?? 0) * 0.8),
      };
      const outstanding = money((row?.current ?? 0) + (row?.d30 ?? 0) + (row?.d60 ?? 0) + (row?.d90 ?? 0) + (row?.older ?? 0));
      const amount = query.method === 'percent' ? money(outstanding * ((query.percent ?? 2) / 100)) : money(aging.current + aging.d30 + aging.d60 + aging.d90 + aging.older);
      const history = await tx.sql.query<{ id: string; asOf: string; method: string; amount: number; journalId: string | null; journalNumber: string | null }>(
        `SELECT p.id, p.as_of::text AS "asOf", p.method, p.amount::float AS amount, p.journal_id AS "journalId", e.number AS "journalNumber"
           FROM fin_provisions p
           LEFT JOIN fin_journal_entries e ON e.id = p.journal_id
          WHERE p.workspace_id = $1
          ORDER BY p.created_at DESC
          LIMIT 20`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, asOf, method: query.method, outstanding, amount, aging, history };
    });
  }

  async postProvision(actor: Actor, workspaceId: string, body: z.infer<typeof provisionBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.provisions);
      const asOf = body.asOf ?? todayIso();
      const [agingRow] = await tx.sql.query<{ current: number; d30: number; d60: number; d90: number; older: number }>(
        `SELECT
            coalesce(sum(CASE WHEN due_on >= $2::date THEN amount - amount_paid ELSE 0 END), 0)::float AS current,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 1 AND 30 THEN amount - amount_paid ELSE 0 END), 0)::float AS d30,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 31 AND 60 THEN amount - amount_paid ELSE 0 END), 0)::float AS d60,
            coalesce(sum(CASE WHEN $2::date - due_on BETWEEN 61 AND 90 THEN amount - amount_paid ELSE 0 END), 0)::float AS d90,
            coalesce(sum(CASE WHEN $2::date - due_on > 90 THEN amount - amount_paid ELSE 0 END), 0)::float AS older
           FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL`,
        [workspaceId, asOf],
      );
      const outstanding = money((agingRow?.current ?? 0) + (agingRow?.d30 ?? 0) + (agingRow?.d60 ?? 0) + (agingRow?.d90 ?? 0) + (agingRow?.older ?? 0));
      const amount = body.method === 'percent'
        ? money(outstanding * ((body.percent ?? 2) / 100))
        : money((agingRow?.current ?? 0) * 0.01 + (agingRow?.d30 ?? 0) * 0.05 + (agingRow?.d60 ?? 0) * 0.15 + (agingRow?.d90 ?? 0) * 0.4 + (agingRow?.older ?? 0) * 0.8);
      const preview = { asOf, amount, method: body.method };
      if (preview.amount <= 0) throw new DomainError('FIN_PROV_ZERO', 'There is nothing to provide');
      const expense = await accountBy(tx, workspaceId, 'bad_debt', '6700');
      const allowance = await accountBy(tx, workspaceId, 'allowance_doubtful', '1150');
      const id = randomUUID();
      const journal = await this.post(tx, scope, actor, preview.asOf, `Bad debt provision ${preview.asOf}`, SOURCE_TYPES.provision, preview.asOf, [
        dr(expense, preview.amount), cr(allowance, preview.amount),
      ]);
      const row = tx.em.create(FinProvisionRecord, {
        id, workspaceId, asOf: preview.asOf, method: body.method, amount: preview.amount, journalId: journal.id, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      return { ...preview, journalId: journal.id, journalNumber: journal.number };
    });
  }

  async reports(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.reports);
      return { items: await tx.em.find(FinSavedReportRecord, { where: { workspaceId }, order: { createdAt: 'DESC' } }) };
    });
  }

  async saveReport(actor: Actor, workspaceId: string, body: z.infer<typeof reportBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.reports);
      const row = tx.em.create(FinSavedReportRecord, {
        id: randomUUID(), workspaceId, name: body.name, kind: body.kind, definition: body.definition, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async icMatches(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.icMatch);
      const page = requestedPage(query);
      const total = (
        await tx.sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM fin_ic_matches WHERE workspace_id = $1`, [workspaceId])
      )[0]?.n ?? 0;
      const items = await tx.sql.query(
        `SELECT m.id, m.counterparty_workspace_id AS "counterpartyWorkspaceId", w.name AS counterparty,
                m.period_end::text AS "periodEnd", m.our_balance::float AS "ourBalance",
                m.their_balance::float AS "theirBalance", m.difference::float AS difference, m.status, m.notes
           FROM fin_ic_matches m
           LEFT JOIN core_workspaces w ON w.id = m.counterparty_workspace_id
          WHERE m.workspace_id = $1
          ORDER BY m.period_end DESC, m.created_at DESC
          ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, items, ...pageFields(total, page) };
    });
  }

  async matchIc(actor: Actor, workspaceId: string, body: z.infer<typeof icMatchBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.icMatch);
      const [ours] = await tx.sql.query<{ balance: number }>(
        `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS balance
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $3
           JOIN fin_accounts a ON a.id = l.account_id AND a.system_key IN ('ic_receivable','ic_payable')
          WHERE l.workspace_id = $1 AND l.counterparty_workspace_id = $2`,
        [workspaceId, body.counterpartyWorkspaceId, body.periodEnd],
      );
      const [theirs] = await tx.sql.query<{ balance: number }>(
        `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS balance
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $3
           JOIN fin_accounts a ON a.id = l.account_id AND a.system_key IN ('ic_receivable','ic_payable')
          WHERE l.workspace_id = $2 AND l.counterparty_workspace_id = $1`,
        [workspaceId, body.counterpartyWorkspaceId, body.periodEnd],
      );
      const ourBalance = money(ours?.balance ?? 0);
      const theirBalance = money(theirs?.balance ?? 0);
      const difference = money(ourBalance + theirBalance);
      const row = tx.em.create(FinIcMatchRecord, {
        id: randomUUID(), organizationId: scope.organizationId, workspaceId,
        counterpartyWorkspaceId: body.counterpartyWorkspaceId, periodEnd: body.periodEnd,
        ourBalance, theirBalance, difference, status: Math.abs(difference) < 0.01 ? 'matched' : 'exception',
        notes: body.notes ?? null, createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async budgetControl(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.planning);
      const settings = await this.settingsRead(tx, scope);
      const page = requestedPage(query);
      const lines = `SELECT a.id, a.code, a.name,
                coalesce((SELECT sum(c.amount) FROM fin_plan_lines c JOIN fin_plans p ON p.id = c.plan_id
                           WHERE p.workspace_id = $1 AND p.is_primary AND c.account_id = a.id), 0)::float AS budget,
                coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
                           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
                          WHERE l.account_id = a.id), 0)::float AS actual
           FROM fin_accounts a
          WHERE a.workspace_id = $1 AND a.account_type = 'expense'`;
      const summary = (
        await tx.sql.query<{ total: number; over: number }>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE budget > 0 AND actual > budget)::int AS over
             FROM (${lines}) lines
            WHERE budget <> 0 OR actual <> 0`,
          [workspaceId],
        )
      )[0];
      const total = summary?.total ?? 0;
      const rows = await tx.sql.query<{ id: string; code: string; name: string; budget: number; actual: number }>(
        `SELECT * FROM (${lines}) lines
          WHERE budget <> 0 OR actual <> 0
          ORDER BY code
          ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
        page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency,
        mode: settings.budgetControlMode,
        items: rows.map((r) => ({ ...r, variance: money(r.budget - r.actual), over: r.budget > 0 && r.actual > r.budget })),
        summary: { over: summary?.over ?? 0 },
        ...pageFields(total, page),
      };
    });
  }

  async submitJournalApproval(tx: OrmTx, workspaceId: string, journalId: string, userId: string, total: number): Promise<boolean> {
    const settings = await tx.em.findOne(FinControlSettingsRecord, { where: { workspaceId } });
    if (!settings?.requireJournalApproval) return false;
    if (total < settings.journalApprovalThreshold) return false;
    const existing = await tx.em.findOne(FinJournalApprovalRecord, { where: { journalId } });
    if (existing?.status === 'approved') return false;
    if (!existing) {
      await tx.em.save(tx.em.create(FinJournalApprovalRecord, {
        id: randomUUID(), workspaceId, journalId, status: 'pending', requestedBy: userId, decidedBy: null, decidedAt: null, reason: null, createdAt: new Date(),
      }));
    }
    return true;
  }
}
