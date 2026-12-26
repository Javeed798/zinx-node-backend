import { z } from 'zod';

import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { addDaysIso, money, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import type { SubledgerService } from './subledger.service.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const asOfQuery = z.object({ asOf: isoDate.optional() });
const segmentFilters = {
  departmentId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  classId: z.string().uuid().optional(),
};
export const rangeQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...segmentFilters,
  compare: z.enum(['prior_period', 'prior_year']).optional(),
});
export const accountLedgerQuery = rangeQuery.extend({ accountId: z.string().uuid() });
export const cashFlowQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });
export const periodicQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  interval: z.enum(['month', 'quarter']).default('month'),
  ...segmentFilters,
});
export const segmentQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  segment: z.enum(['department', 'location', 'project', 'class']),
});

type SegmentFilter = { departmentId?: string | undefined; locationId?: string | undefined; projectId?: string | undefined; classId?: string | undefined };
const SEGMENT_COLUMNS: Record<keyof SegmentFilter, string> = {
  departmentId: 'department_id',
  locationId: 'location_id',
  projectId: 'project_id',
  classId: 'class_id',
};
const SEGMENT_SOURCES: Record<string, { column: string; join: string }> = {
  department: { column: 'department_id', join: `SELECT id, name FROM cfg_options WHERE id = ANY($1::uuid[])` },
  location: { column: 'location_id', join: `SELECT id, name FROM peo_locations WHERE id = ANY($1::uuid[])` },
  project: { column: 'project_id', join: `SELECT id, name FROM prj_projects WHERE id = ANY($1::uuid[])` },
  class: { column: 'class_id', join: `SELECT id, code || ' · ' || name AS name FROM fin_classes WHERE id = ANY($1::uuid[])` },
};
const MAX_COLUMNS = 24;

function segmentSql(p: Params, filter: SegmentFilter): string {
  return (Object.keys(SEGMENT_COLUMNS) as (keyof SegmentFilter)[])
    .filter((k) => filter[k])
    .map((k) => ` AND l.${SEGMENT_COLUMNS[k]} = ${p.add(filter[k])}`)
    .join('');
}

function shiftYear(date: string, years: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
  return `${y + years}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Cash flow classification for a balance-sheet account (indirect method). */
function cashFlowSection(a: { accountType: string; subtype: string | null; name: string }): 'cash' | 'operating' | 'investing' | 'financing' {
  const sub = (a.subtype ?? '').toLowerCase();
  if (a.accountType === 'asset' && (sub === 'cash' || sub === 'bank')) return 'cash';
  if (a.accountType === 'equity') return 'financing';
  if (a.accountType === 'liability' && (sub === 'long_term' || sub === 'loan' || sub === 'non_current')) return 'financing';
  if (a.accountType === 'asset' && (sub === 'fixed' || sub === 'investment' || sub === 'non_current')) {
    return /depreciation|amortization|amortisation/i.test(a.name) ? 'operating' : 'investing';
  }
  return 'operating';
}

type BalanceRow = { id: string; code: string; name: string; accountType: string; subtype: string | null; debit: number; credit: number };

/** Posted lines only: drafts never count, and reversed entries stay in because their reversal cancels them. */
const POSTED = `EXISTS (SELECT 1 FROM fin_journal_entries e WHERE e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3)`;

export function fiscalYearStart(today: string, startMonth: number): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const year = m >= startMonth ? y : y - 1;
  return `${year}-${String(startMonth).padStart(2, '0')}-01`;
}

function signed(row: Pick<BalanceRow, 'accountType' | 'debit' | 'credit'>): number {
  return money(row.accountType === 'asset' || row.accountType === 'expense' ? row.debit - row.credit : row.credit - row.debit);
}

export class ReportsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly subledgers: SubledgerService,
  ) {}

  private balances(tx: SqlExecutor, workspaceId: string, from: string, to: string, types?: readonly string[], filter: SegmentFilter = {}) {
    const p = new Params([workspaceId, from, to]);
    const typeSql = types ? `AND a.account_type = ANY(${p.add(types)}::text[])` : '';
    const seg = segmentSql(p, filter);
    return tx.query<BalanceRow>(
      `SELECT a.id, a.code, a.name, a.account_type AS "accountType", a.subtype,
              coalesce(sum(l.debit), 0)::float AS debit, coalesce(sum(l.credit), 0)::float AS credit
         FROM fin_accounts a
         LEFT JOIN fin_journal_lines l ON l.account_id = a.id AND ${POSTED}${seg}
        WHERE a.workspace_id = $1 ${typeSql}
        GROUP BY a.id ORDER BY a.code`,
      p.values,
    );
  }

  private range(query: { from?: string | undefined; to?: string | undefined }, startMonth: number) {
    const to = query.to ?? todayIso();
    const from = query.from ?? fiscalYearStart(to, startMonth);
    return { from, to };
  }

  async trialBalance(actor: Actor, workspaceId: string, query: z.infer<typeof asOfQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const asOf = query.asOf ?? todayIso();
      const rows = (await this.balances(tx, workspaceId, '0001-01-01', asOf)).filter((r) => r.debit !== 0 || r.credit !== 0);
      const lines = rows.map((r) => {
        const net = money(r.debit - r.credit);
        return { ...r, debitBalance: net > 0 ? net : 0, creditBalance: net < 0 ? -net : 0 };
      });
      const debit = money(lines.reduce((s, l) => s + l.debitBalance, 0));
      const credit = money(lines.reduce((s, l) => s + l.creditBalance, 0));
      return { currency: scope.settings.baseCurrency, asOf, lines, totals: { debit, credit, balanced: debit === credit } };
    });
  }

  async profitAndLoss(actor: Actor, workspaceId: string, query: z.infer<typeof rangeQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const { from, to } = this.range(query, scope.settings.fiscalYearStartMonth);
      const filter: SegmentFilter = query;
      const rows = await this.balances(tx, workspaceId, from, to, ['revenue', 'expense'], filter);
      let compare: { from: string; to: string } | null = null;
      if (query.compare === 'prior_year') compare = { from: shiftYear(from, -1), to: shiftYear(to, -1) };
      if (query.compare === 'prior_period') {
        const days = daysInclusive(from, to);
        compare = { from: addDaysIso(from, -days), to: addDaysIso(from, -1) };
      }
      const priorRows = compare ? await this.balances(tx, workspaceId, compare.from, compare.to, ['revenue', 'expense'], filter) : [];
      const prior = new Map(priorRows.map((r) => [r.id, signed(r)]));
      const section = (type: string) => {
        const lines = rows
          .filter((r) => r.accountType === type)
          .map((r) => {
            const amount = signed(r);
            const before = prior.get(r.id) ?? 0;
            return {
              id: r.id, code: r.code, name: r.name, subtype: r.subtype, amount,
              ...(compare ? { prior: before, change: money(amount - before), changePct: before ? money(((amount - before) / Math.abs(before)) * 100) : null } : {}),
            };
          })
          .filter((l) => l.amount !== 0 || (compare && l.prior !== 0));
        return {
          lines,
          total: money(lines.reduce((s, l) => s + l.amount, 0)),
          ...(compare ? { priorTotal: money(lines.reduce((s, l) => s + (l.prior ?? 0), 0)) } : {}),
        };
      };
      const revenue = section('revenue');
      const expenses = section('expense');
      const cogs = money(expenses.lines.filter((l) => l.subtype === 'cogs').reduce((s, l) => s + l.amount, 0));
      const priorCogs = money(expenses.lines.filter((l) => l.subtype === 'cogs').reduce((s, l) => s + (l.prior ?? 0), 0));
      return {
        currency: scope.settings.baseCurrency, from, to, revenue, expenses,
        grossProfit: money(revenue.total - cogs), netIncome: money(revenue.total - expenses.total),
        comparison: compare
          ? {
              ...compare, basis: query.compare,
              grossProfit: money((revenue.priorTotal ?? 0) - priorCogs),
              netIncome: money((revenue.priorTotal ?? 0) - (expenses.priorTotal ?? 0)),
            }
          : null,
      };
    });
  }

  async balanceSheet(actor: Actor, workspaceId: string, query: z.infer<typeof asOfQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const asOf = query.asOf ?? todayIso();
      const rows = await this.balances(tx, workspaceId, '0001-01-01', asOf);
      const section = (type: string) => {
        const lines = rows.filter((r) => r.accountType === type).map((r) => ({ id: r.id, code: r.code, name: r.name, subtype: r.subtype, amount: signed(r) }))
          .filter((l) => l.amount !== 0);
        return { lines, total: money(lines.reduce((s, l) => s + l.amount, 0)) };
      };
      const earnings = money(rows.filter((r) => r.accountType === 'revenue').reduce((s, r) => s + signed(r), 0)
        - rows.filter((r) => r.accountType === 'expense').reduce((s, r) => s + signed(r), 0));
      const assets = section('asset');
      const liabilities = section('liability');
      const equity = section('equity');
      const equityTotal = money(equity.total + earnings);
      return {
        currency: scope.settings.baseCurrency, asOf, assets, liabilities,
        equity: { ...equity, retainedEarnings: earnings, total: equityTotal },
        balanced: money(assets.total) === money(liabilities.total + equityTotal),
      };
    });
  }

  async accountLedger(actor: Actor, workspaceId: string, query: z.infer<typeof accountLedgerQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const to = query.to ?? todayIso();
      const from = query.from ?? fiscalYearStart(to, scope.settings.fiscalYearStartMonth);
      const [account] = await tx.query<{ id: string; code: string; name: string; accountType: string }>(
        `SELECT id, code, name, account_type AS "accountType" FROM fin_accounts WHERE id = $1 AND workspace_id = $2`,
        [query.accountId, workspaceId],
      );
      if (!account) return { currency: scope.settings.baseCurrency, from, to, account: null, opening: 0, closing: 0, lines: [] };
      const debitNormal = account.accountType === 'asset' || account.accountType === 'expense';
      const [open] = await tx.query<{ debit: number; credit: number }>(
        `SELECT coalesce(sum(l.debit), 0)::float AS debit, coalesce(sum(l.credit), 0)::float AS credit
           FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id
          WHERE l.account_id = $1 AND e.status <> 'draft' AND e.entry_date < $2`,
        [account.id, from],
      );
      const opening = money(debitNormal ? (open?.debit ?? 0) - (open?.credit ?? 0) : (open?.credit ?? 0) - (open?.debit ?? 0));
      const rows = await tx.query<{ debit: number; credit: number } & Record<string, unknown>>(
        `SELECT l.id, e.id AS "entryId", e.number, e.entry_date::text AS "entryDate", e.source_type AS "sourceType",
                coalesce(l.description, e.memo) AS description, l.debit::float AS debit, l.credit::float AS credit
           FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id
          WHERE l.account_id = $1 AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
          ORDER BY e.entry_date, e.created_at, l.line_no
          LIMIT 2000`,
        [account.id, from, to],
      );
      let running = opening;
      const lines = rows.map((r) => {
        running = money(running + (debitNormal ? r.debit - r.credit : r.credit - r.debit));
        return { ...r, balance: running };
      });
      return { currency: scope.settings.baseCurrency, from, to, account, opening, closing: running, lines };
    });
  }

  /** Indirect-method statement of cash flows; `reconciles` proves net income plus working-capital moves equals the change in cash. */
  async cashFlow(actor: Actor, workspaceId: string, query: z.infer<typeof cashFlowQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const { from, to } = this.range(query, scope.settings.fiscalYearStartMonth);
      const rows = await this.balances(tx, workspaceId, from, to);
      const before = await this.balances(tx, workspaceId, '0001-01-01', addDaysIso(from, -1));
      const opening = new Map(before.map((r) => [r.id, money(r.debit - r.credit)]));
      const netIncome = money(rows.filter((r) => r.accountType === 'revenue' || r.accountType === 'expense').reduce((s, r) => s + (r.credit - r.debit), 0));
      type FlowLine = { id: string; code: string; name: string; amount: number };
      const sections: Record<'operating' | 'investing' | 'financing', FlowLine[]> = { operating: [], investing: [], financing: [] };
      let openingCash = 0;
      let cashChange = 0;
      for (const r of rows) {
        if (r.accountType === 'revenue' || r.accountType === 'expense') continue;
        const kind = cashFlowSection(r);
        if (kind === 'cash') {
          openingCash += opening.get(r.id) ?? 0;
          cashChange += r.debit - r.credit;
          continue;
        }
        const amount = money(r.credit - r.debit);
        if (amount !== 0) sections[kind].push({ id: r.id, code: r.code, name: r.name, amount });
      }
      const total = (list: { amount: number }[]) => money(list.reduce((s, l) => s + l.amount, 0));
      const operatingTotal = money(netIncome + total(sections.operating));
      const investingTotal = total(sections.investing);
      const financingTotal = total(sections.financing);
      const netChange = money(operatingTotal + investingTotal + financingTotal);
      return {
        currency: scope.settings.baseCurrency, from, to, netIncome,
        operating: { adjustments: sections.operating, total: operatingTotal },
        investing: { lines: sections.investing, total: investingTotal },
        financing: { lines: sections.financing, total: financingTotal },
        netChange,
        openingCash: money(openingCash),
        closingCash: money(openingCash + cashChange),
        reconciles: netChange === money(cashChange),
      };
    });
  }

  /** Profit and loss with one column per month or quarter. */
  async profitAndLossByPeriod(actor: Actor, workspaceId: string, query: z.infer<typeof periodicQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const { from, to } = this.range(query, scope.settings.fiscalYearStartMonth);
      const p = new Params([workspaceId, from, to, query.interval]);
      const seg = segmentSql(p, query);
      const columns = await tx.query<{ key: string; start: string }>(
        `SELECT to_char(g, 'YYYY-MM-DD') AS key, g::date::text AS start
           FROM generate_series(date_trunc($3, $1::date), date_trunc($3, $2::date), ('1 ' || $3)::interval) g`,
        [from, to, query.interval],
      );
      if (columns.length > MAX_COLUMNS) {
        return { error: `Pick a shorter range — at most ${MAX_COLUMNS} columns`, currency: scope.settings.baseCurrency, from, to, interval: query.interval, columns: [], revenue: [], expenses: [], totals: [] };
      }
      const cells = await tx.query<{ id: string; bucket: string; debit: number; credit: number }>(
        `SELECT l.account_id AS id, to_char(date_trunc($4, e.entry_date), 'YYYY-MM-DD') AS bucket,
                sum(l.debit)::float AS debit, sum(l.credit)::float AS credit
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
           JOIN fin_accounts a ON a.id = l.account_id AND a.account_type IN ('revenue','expense')
          WHERE l.workspace_id = $1${seg}
          GROUP BY 1, 2`,
        p.values,
      );
      const accounts = await tx.query<{ id: string; code: string; name: string; accountType: string; subtype: string | null }>(
        `SELECT id, code, name, account_type AS "accountType", subtype FROM fin_accounts
          WHERE workspace_id = $1 AND account_type IN ('revenue','expense') AND id = ANY($2::uuid[]) ORDER BY code`,
        [workspaceId, [...new Set(cells.map((c) => c.id))]],
      );
      const label = (start: string) => {
        const [y, m] = start.split('-').map(Number) as [number, number];
        return query.interval === 'quarter' ? `Q${Math.floor((m - 1) / 3) + 1} ${y}` : new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      };
      const keys = columns.map((c) => c.key);
      const row = (a: (typeof accounts)[number]) => {
        const values = keys.map((k) => {
          const c = cells.find((x) => x.id === a.id && x.bucket === k);
          return c ? signed({ accountType: a.accountType, debit: c.debit, credit: c.credit }) : 0;
        });
        return { id: a.id, code: a.code, name: a.name, subtype: a.subtype, values, total: money(values.reduce((s, v) => s + v, 0)) };
      };
      const revenue = accounts.filter((a) => a.accountType === 'revenue').map(row);
      const expenses = accounts.filter((a) => a.accountType === 'expense').map(row);
      const sum = (list: { values: number[] }[], i: number) => money(list.reduce((s, r) => s + (r.values[i] ?? 0), 0));
      const totals = keys.map((_, i) => ({ revenue: sum(revenue, i), expenses: sum(expenses, i), netIncome: money(sum(revenue, i) - sum(expenses, i)) }));
      return {
        currency: scope.settings.baseCurrency, from, to, interval: query.interval,
        columns: columns.map((c) => ({ key: c.key, label: label(c.start) })),
        revenue, expenses, totals,
        grandTotal: {
          revenue: money(totals.reduce((s, t) => s + t.revenue, 0)),
          expenses: money(totals.reduce((s, t) => s + t.expenses, 0)),
          netIncome: money(totals.reduce((s, t) => s + t.netIncome, 0)),
        },
      };
    });
  }

  /** Profit and loss with one column per department, location, project or class (plus untagged). */
  async profitAndLossBySegment(actor: Actor, workspaceId: string, query: z.infer<typeof segmentQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.reports);
      const { from, to } = this.range(query, scope.settings.fiscalYearStartMonth);
      const source = SEGMENT_SOURCES[query.segment]!;
      const cells = await tx.query<{ id: string; segmentId: string | null; debit: number; credit: number }>(
        `SELECT l.account_id AS id, l.${source.column} AS "segmentId", sum(l.debit)::float AS debit, sum(l.credit)::float AS credit
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN $2 AND $3
           JOIN fin_accounts a ON a.id = l.account_id AND a.account_type IN ('revenue','expense')
          WHERE l.workspace_id = $1
          GROUP BY 1, 2`,
        [workspaceId, from, to],
      );
      const ids = [...new Set(cells.map((c) => c.segmentId).filter((v): v is string => !!v))];
      const names = ids.length ? await tx.query<{ id: string; name: string }>(source.join, [ids]) : [];
      const columns = [
        ...names.sort((a, b) => a.name.localeCompare(b.name)).map((n) => ({ key: n.id, label: n.name })),
        ...(cells.some((c) => !c.segmentId) ? [{ key: 'none', label: 'Untagged' }] : []),
      ];
      const accounts = await tx.query<{ id: string; code: string; name: string; accountType: string; subtype: string | null }>(
        `SELECT id, code, name, account_type AS "accountType", subtype FROM fin_accounts WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY code`,
        [workspaceId, [...new Set(cells.map((c) => c.id))]],
      );
      const row = (a: (typeof accounts)[number]) => {
        const values = columns.map((col) => {
          const list = cells.filter((x) => x.id === a.id && (x.segmentId ?? 'none') === col.key);
          return money(list.reduce((s, c) => s + signed({ accountType: a.accountType, debit: c.debit, credit: c.credit }), 0));
        });
        return { id: a.id, code: a.code, name: a.name, subtype: a.subtype, values, total: money(values.reduce((s, v) => s + v, 0)) };
      };
      const revenue = accounts.filter((a) => a.accountType === 'revenue').map(row);
      const expenses = accounts.filter((a) => a.accountType === 'expense').map(row);
      const sum = (list: { values: number[] }[], i: number) => money(list.reduce((s, r) => s + (r.values[i] ?? 0), 0));
      const totals = columns.map((_, i) => ({ revenue: sum(revenue, i), expenses: sum(expenses, i), netIncome: money(sum(revenue, i) - sum(expenses, i)) }));
      return { currency: scope.settings.baseCurrency, from, to, segment: query.segment, columns, revenue, expenses, totals };
    });
  }

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.dashboard);
      const today = todayIso();
      const fyStart = fiscalYearStart(today, scope.settings.fiscalYearStartMonth);
      const [k] = await tx.query<Record<string, number>>(
        `WITH b AS (
           SELECT a.account_type, a.system_key, a.subtype,
                  coalesce(sum(l.debit) FILTER (WHERE e.entry_date <= $2), 0) - coalesce(sum(l.credit) FILTER (WHERE e.entry_date <= $2), 0) AS net,
                  coalesce(sum(l.credit - l.debit) FILTER (WHERE e.entry_date BETWEEN $3 AND $2), 0) AS period
             FROM fin_accounts a
             LEFT JOIN fin_journal_lines l ON l.account_id = a.id
             LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
            WHERE a.workspace_id = $1 AND (l.id IS NULL OR e.id IS NOT NULL)
            GROUP BY a.id)
         SELECT coalesce(sum(net) FILTER (WHERE subtype IN ('cash','bank')), 0)::float AS cash,
                coalesce(sum(net) FILTER (WHERE system_key = 'ar'), 0)::float AS receivable,
                coalesce(-sum(net) FILTER (WHERE system_key IN ('ap','reimbursements')), 0)::float AS payable,
                coalesce(sum(period) FILTER (WHERE account_type = 'revenue'), 0)::float AS revenue,
                coalesce(-sum(period) FILTER (WHERE account_type = 'expense'), 0)::float AS expenses
           FROM b`,
        [workspaceId, today, fyStart],
      );
      const trend = await tx.query(
        `WITH m AS (
           SELECT date_trunc('month', e.entry_date)::date AS month,
                  sum(l.credit - l.debit) FILTER (WHERE a.account_type = 'revenue') AS revenue,
                  sum(l.debit - l.credit) FILTER (WHERE a.account_type = 'expense') AS expenses
             FROM fin_journal_lines l
             JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
             JOIN fin_accounts a ON a.id = l.account_id
            WHERE l.workspace_id = $1 AND e.entry_date >= date_trunc('month', $2::date) - interval '11 months' AND e.entry_date <= $2
            GROUP BY 1)
         SELECT to_char(g, 'YYYY-MM') AS month, coalesce(m.revenue, 0)::float AS revenue, coalesce(m.expenses, 0)::float AS expenses
           FROM generate_series(date_trunc('month', $2::date) - interval '11 months', date_trunc('month', $2::date), interval '1 month') g
           LEFT JOIN m ON m.month = g::date
          ORDER BY g`,
        [workspaceId, today],
      );
      const recent = await tx.query(
        `SELECT id, number, entry_date::text AS "entryDate", memo, status, source_type AS "sourceType", total::float AS total
           FROM fin_journal_entries WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 8`,
        [workspaceId],
      );
      const [drafts] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM fin_journal_entries WHERE workspace_id = $1 AND status = 'draft'`,
        [workspaceId],
      );
      const pending = await this.subledgers.pending(tx, workspaceId, scope.settings.baseCurrency.toUpperCase());
      const revenue = k?.revenue ?? 0;
      const expenses = k?.expenses ?? 0;
      return {
        currency: scope.settings.baseCurrency,
        fiscalYearStart: fyStart,
        settings: scope.settings,
        kpis: {
          cash: money(k?.cash ?? 0), receivable: money(k?.receivable ?? 0), payable: money(k?.payable ?? 0),
          revenue: money(revenue), expenses: money(expenses), netIncome: money(revenue - expenses),
        },
        trend,
        recent,
        drafts: drafts?.n ?? 0,
        pending,
      };
    });
  }
}
