import { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { audit, contains, money, pageFrom, paged, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type FinanceAccess, type FinanceSettings, loadFinanceSettings } from '../access.js';
import { FINANCE_SLUGS as F, SOURCE_TYPES, type SystemKey } from '../common.js';
import { convertLines, rateFor } from '../fx.js';
import { createJournal, type JournalLineInput, openDate, reverseJournal, systemAccounts } from '../journal.js';

type Candidate = { id: string; ref: string; date: string; amount: number; tax: number; kind: string; party: string | null; currency: string };

/**
 * Wraps a rule's candidates (`c`) so foreign-currency documents only count as postable once the
 * organization has a spot rate on or before the document date. `$1` workspace, `$2` base, `$3` org.
 */
const RATED = `(c.currency = $2 OR EXISTS (
  SELECT 1 FROM fin_exchange_rates r
   WHERE r.organization_id = $3 AND r.rate_type = 'spot' AND r.rate_date <= c.date::date
     AND ((r.from_currency = c.currency AND r.to_currency = $2) OR (r.from_currency = $2 AND r.to_currency = c.currency))))`;
const candidates = (rule: Rule) =>
  `(SELECT x.id, ${rule.columns}, upper(coalesce(x.currency, $2)) AS currency FROM ${rule.from} AND ${notPosted(rule.type)}) c`;

/**
 * One subledger → general ledger posting rule. `from` is a `FROM … WHERE …` fragment over alias `x`
 * selecting source documents that should be on the books; `undo` selects those that no longer should.
 */
type Rule = {
  type: string;
  label: string;
  table: string;
  from: string;
  columns: string;
  undo: string;
  memo: (row: Candidate) => string;
  lines: (row: Candidate, acc: Record<SystemKey, string>) => JournalLineInput[];
};

const dr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: amount, credit: 0, description: description ?? null });
const cr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: 0, credit: amount, description: description ?? null });

const RULES: readonly Rule[] = [
  {
    type: SOURCE_TYPES.crmInvoice,
    label: 'Customer invoices',
    table: 'crm_invoices',
    from: `crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id
           WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('sent','paid') AND x.amount > 0`,
    columns: `x.invoice_number AS ref, coalesce(x.issued_on, x.created_at::date)::text AS date, x.amount::float AS amount,
              least(x.tax_total, x.amount)::float AS tax, 'invoice' AS kind, c.name AS party`,
    undo: `(x.deleted_at IS NOT NULL OR x.status IN ('void','draft'))`,
    memo: (r) => `Customer invoice ${r.ref}${r.party ? ` · ${r.party}` : ''}`,
    lines: (r, a) => [dr(a.ar, r.amount), cr(a.revenue, money(r.amount - r.tax)), cr(a.tax_payable, r.tax)],
  },
  {
    type: SOURCE_TYPES.crmReceipt,
    label: 'Customer payments',
    table: 'crm_invoices',
    // Invoices settled by marking them paid; ones with recorded payments post per payment (`sls_payment`).
    from: `crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id
           WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'paid' AND x.amount > 0
             AND NOT EXISTS (SELECT 1 FROM sls_payments p WHERE p.invoice_id = x.id)`,
    columns: `x.invoice_number AS ref, x.updated_at::date::text AS date, x.amount::float AS amount, 0::float AS tax, 'receipt' AS kind, c.name AS party`,
    undo: `(x.deleted_at IS NOT NULL OR x.status <> 'paid')`,
    memo: (r) => `Payment received for ${r.ref}${r.party ? ` · ${r.party}` : ''}`,
    lines: (r, a) => [dr(a.bank, r.amount), cr(a.ar, r.amount)],
  },
  {
    type: SOURCE_TYPES.salesPayment,
    label: 'Payments received',
    table: 'sls_payments',
    from: `sls_payments x JOIN crm_invoices v ON v.id = x.invoice_id LEFT JOIN crm_companies c ON c.id = x.company_id
           WHERE x.workspace_id = $1 AND x.status = 'recorded' AND x.method <> 'credit_note'
             AND coalesce(x.reference, '') NOT LIKE 'CA-%'`,
    columns: `x.number || ' / ' || v.invoice_number AS ref, x.received_on::text AS date, x.amount::float AS amount, 0::float AS tax,
              x.method AS kind, c.name AS party`,
    // Credit-note settlements move no cash; the credit note entry already reduced AR.
    undo: `(x.status = 'reversed' OR x.method = 'credit_note')`,
    memo: (r) => `Payment ${r.ref}${r.party ? ` from ${r.party}` : ''}`,
    lines: (r, a) => [dr(a.bank, r.amount), cr(a.ar, r.amount)],
  },
  {
    type: SOURCE_TYPES.salesCreditNote,
    label: 'Customer credit notes',
    table: 'sls_credit_notes',
    from: `sls_credit_notes x LEFT JOIN crm_companies c ON c.id = x.company_id
           WHERE x.workspace_id = $1 AND x.status = 'issued' AND x.total > 0`,
    columns: `x.number AS ref, x.issued_on::text AS date, x.total::float AS amount, least(x.tax_total, x.total)::float AS tax,
              'credit_note' AS kind, c.name AS party`,
    undo: `x.status = 'void'`,
    memo: (r) => `Credit note ${r.ref}${r.party ? ` · ${r.party}` : ''}`,
    lines: (r, a) => [dr(a.revenue, money(r.amount - r.tax)), dr(a.tax_payable, r.tax), cr(a.ar, r.amount)],
  },
  {
    type: SOURCE_TYPES.vendorInvoice,
    label: 'Vendor invoices',
    table: 'scm_vendor_invoices',
    from: `scm_vendor_invoices x JOIN scm_vendors v ON v.id = x.vendor_id
           WHERE x.workspace_id = $1 AND x.status IN ('approved','partially_paid','paid') AND x.total > 0`,
    columns: `x.number || ' / ' || x.vendor_invoice_no AS ref, x.invoice_date::text AS date, x.total::float AS amount,
              least(x.tax_total, x.total)::float AS tax, x.kind, v.name AS party`,
    undo: `x.status IN ('cancelled','rejected')`,
    memo: (r) => `${r.kind === 'credit_note' ? 'Vendor credit note' : 'Vendor invoice'} ${r.ref}${r.party ? ` · ${r.party}` : ''}`,
    lines: (r, a) => {
      const net = money(r.amount - r.tax);
      const lines = r.kind === 'credit_note'
        ? [dr(a.ap, r.amount), cr(a.purchases, net), cr(a.tax_receivable, r.tax)]
        : [dr(a.purchases, net), dr(a.tax_receivable, r.tax), cr(a.ap, r.amount)];
      return lines;
    },
  },
  {
    type: SOURCE_TYPES.vendorPayment,
    label: 'Vendor payments',
    table: 'scm_payments',
    from: `scm_payments x JOIN scm_vendors v ON v.id = x.vendor_id
           WHERE x.workspace_id = $1 AND x.status = 'paid'`,
    columns: `x.number AS ref, coalesce(x.paid_on, x.updated_at::date)::text AS date, x.amount::float AS amount, 0::float AS tax, 'payment' AS kind, v.name AS party`,
    undo: `x.status IN ('reversed','cancelled','failed')`,
    memo: (r) => `Payment ${r.ref}${r.party ? ` to ${r.party}` : ''}`,
    lines: (r, a) => [dr(a.ap, r.amount), cr(a.bank, r.amount)],
  },
  {
    type: SOURCE_TYPES.expenseClaim,
    label: 'Expense claims',
    table: 'peo_expenses',
    from: `peo_expenses x JOIN peo_employees e ON e.id = x.employee_id
           WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('approved','reimbursed') AND x.amount > 0`,
    columns: `left(x.category || ': ' || x.description, 120) AS ref, x.expense_date::text AS date, x.amount::float AS amount, 0::float AS tax,
              'claim' AS kind, trim(concat_ws(' ', e.first_name, e.last_name)) AS party`,
    undo: `(x.deleted_at IS NOT NULL OR x.status IN ('rejected','draft','submitted'))`,
    memo: (r) => `Expense claim${r.party ? ` by ${r.party}` : ''} · ${r.ref}`,
    lines: (r, a) => [dr(a.employee_expenses, r.amount), cr(a.reimbursements, r.amount)],
  },
  {
    type: SOURCE_TYPES.expenseReimbursement,
    label: 'Expense reimbursements',
    table: 'peo_expenses',
    from: `peo_expenses x JOIN peo_employees e ON e.id = x.employee_id
           WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'reimbursed' AND x.amount > 0`,
    columns: `left(x.category || ': ' || x.description, 120) AS ref, x.updated_at::date::text AS date, x.amount::float AS amount, 0::float AS tax,
              'reimbursement' AS kind, trim(concat_ws(' ', e.first_name, e.last_name)) AS party`,
    undo: `(x.deleted_at IS NOT NULL OR x.status <> 'reimbursed')`,
    memo: (r) => `Reimbursed${r.party ? ` ${r.party}` : ''} · ${r.ref}`,
    lines: (r, a) => [dr(a.reimbursements, r.amount), cr(a.bank, r.amount)],
  },
];

const BATCH = 500;
const notPosted = (type: string) =>
  `NOT EXISTS (SELECT 1 FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = '${type}' AND j.source_id = x.id)`;

export type SyncResult = {
  posted: Record<string, number>;
  reversed: Record<string, number>;
  skippedCurrency: Record<string, number>;
  syncedAt: string;
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const subledgerQuery = z.object({
  status: z.string().trim().max(40).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  asOf: isoDate.optional(),
});

const AGING_SQL = (due: string, asOf: string) => `CASE
  WHEN ${due} IS NULL OR ${due} >= ${asOf} THEN 'current'
  WHEN ${asOf} - ${due} <= 30 THEN '1_30'
  WHEN ${asOf} - ${due} <= 60 THEN '31_60'
  WHEN ${asOf} - ${due} <= 90 THEN '61_90'
  ELSE '90_plus' END`;

export class SubledgerService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly logger: Logger,
  ) {}

  /** Counts of source documents waiting to be posted (or reversed), per rule, without writing anything. */
  async pending(tx: SqlExecutor, workspaceId: string, currency: string) {
    const out: { type: string; label: string; toPost: number; toReverse: number; otherCurrency: number }[] = [];
    const organizationId = await this.organizationOf(tx, workspaceId);
    for (const rule of RULES) {
      const [row] = await tx.query<{ toPost: number; otherCurrency: number }>(
        `SELECT count(*) FILTER (WHERE ${RATED})::int AS "toPost",
                count(*) FILTER (WHERE NOT ${RATED})::int AS "otherCurrency"
           FROM ${candidates(rule)}`,
        [workspaceId, currency.toUpperCase(), organizationId],
      );
      const [undo] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM fin_journal_entries j
           JOIN ${rule.table} x ON x.id = j.source_id
          WHERE j.workspace_id = $1 AND j.source_type = '${rule.type}' AND j.status = 'posted' AND ${rule.undo}`,
        [workspaceId],
      );
      out.push({ type: rule.type, label: rule.label, toPost: row?.toPost ?? 0, toReverse: undo?.n ?? 0, otherCurrency: row?.otherCurrency ?? 0 });
    }
    return out;
  }

  async syncNow(actor: Actor, workspaceId: string): Promise<SyncResult> {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const result = await this.syncIn(tx, scope.organizationId, workspaceId, scope.settings, actor.userId);
      await audit(tx, {
        organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: 'fin_sync', entityId: null, action: 'synced', data: result,
      });
      return result;
    });
  }

  private async organizationOf(tx: SqlExecutor, workspaceId: string): Promise<string> {
    const [row] = await tx.query<{ id: string }>(`SELECT organization_id AS id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    return row?.id ?? '00000000-0000-0000-0000-000000000000';
  }

  /** Scheduler pass over every workspace that has Finance set up with automatic posting on. */
  async tick(): Promise<void> {
    const workspaces = await this.sql.read((tx) =>
      tx.query<{ workspaceId: string; organizationId: string }>(
        `SELECT s.workspace_id AS "workspaceId", s.organization_id AS "organizationId"
           FROM fin_settings s JOIN core_workspaces w ON w.id = s.workspace_id AND w.deleted_at IS NULL
          WHERE s.auto_post`,
      ),
    );
    for (const ws of workspaces) {
      try {
        await this.sql.run(async (tx) => {
          const settings = await loadFinanceSettings(tx, ws.workspaceId);
          await this.syncIn(tx, ws.organizationId, ws.workspaceId, settings, null);
        });
      } catch (error) {
        this.logger.warn({ workspaceId: ws.workspaceId, error: error instanceof Error ? error.message : String(error) }, 'finance subledger sync failed');
      }
    }
  }

  private async syncIn(tx: SqlExecutor, organizationId: string, workspaceId: string, settings: FinanceSettings, userId: string | null): Promise<SyncResult> {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-sync:' || $1))`, [workspaceId]);
    const acc = await systemAccounts(tx, workspaceId);
    const currency = settings.baseCurrency.toUpperCase();
    const result: SyncResult = { posted: {}, reversed: {}, skippedCurrency: {}, syncedAt: new Date().toISOString() };
    const today = openDate(todayIso(), settings.lockDate);

    for (const rule of RULES) {
      const rows = await tx.query<Candidate>(
        `SELECT c.* FROM ${candidates(rule)} WHERE ${RATED} ORDER BY c.date, c.id LIMIT ${BATCH}`,
        [workspaceId, currency, organizationId],
      );
      let posted = 0;
      for (const row of rows) {
        let lines = rule.lines(row, acc).filter((l) => l.debit > 0 || l.credit > 0);
        if (lines.length < 2) continue;
        let fx: { txnCurrency: string | null; exchangeRate: number | null } = { txnCurrency: null, exchangeRate: null };
        if (row.currency !== currency) {
          const rate = await rateFor(tx, organizationId, row.currency, currency, row.date);
          if (!rate) continue;
          lines = convertLines(lines, rate.rate);
          fx = { txnCurrency: row.currency, exchangeRate: rate.rate };
        }
        await createJournal(tx, {
          ...fx,
          organizationId,
          workspaceId,
          entryDate: openDate(row.date, settings.lockDate),
          memo: rule.memo(row),
          currency,
          lines,
          status: 'posted',
          userId,
          sourceType: rule.type,
          sourceId: row.id,
          sourceRef: row.ref,
        });
        posted += 1;
      }
      if (posted) result.posted[rule.type] = posted;

      const [skipped] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${candidates(rule)} WHERE NOT ${RATED}`,
        [workspaceId, currency, organizationId],
      );
      if (skipped?.n) result.skippedCurrency[rule.type] = skipped.n;

      const undo = await tx.query<{ id: string }>(
        `SELECT j.id FROM fin_journal_entries j
           JOIN ${rule.table} x ON x.id = j.source_id
          WHERE j.workspace_id = $1 AND j.source_type = '${rule.type}' AND j.status = 'posted' AND ${rule.undo}
          LIMIT ${BATCH}`,
        [workspaceId],
      );
      for (const entry of undo) {
        await reverseJournal(tx, workspaceId, entry.id, today, userId, null);
      }
      if (undo.length) result.reversed[rule.type] = undo.length;
    }
    await tx.query(`UPDATE fin_settings SET last_synced_at = now() WHERE workspace_id = $1`, [workspaceId]);
    return result;
  }

  // ---- subledger views

  async receivables(actor: Actor, workspaceId: string, query: z.infer<typeof subledgerQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.receivables);
      const asOf = query.asOf ?? todayIso();
      const page = pageFrom(query);
      const p = new Params([workspaceId, asOf]);
      const where = ['x.workspace_id = $1', 'x.deleted_at IS NULL', '$2::date IS NOT NULL'];
      if (query.status === 'open') where.push(`x.status = 'sent'`);
      else if (query.status === 'overdue') where.push(`x.status = 'sent' AND x.due_on < $2::date`);
      else if (query.status) where.push(`x.status = ${p.add(query.status)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(x.invoice_number ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const from = `crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id WHERE ${clause}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT x.id, x.invoice_number AS number, c.name AS "customerName", x.company_id AS "companyId", x.deal_id AS "dealId",
                x.amount::float AS amount, x.amount_paid::float AS "amountPaid", (x.amount - x.amount_paid)::float AS outstanding,
                x.sales_order_id AS "salesOrderId", x.currency, x.status, x.due_on::text AS "dueOn", x.created_at AS "createdAt",
                CASE WHEN x.status = 'sent' AND x.due_on < $2::date THEN ($2::date - x.due_on) ELSE 0 END AS "daysOverdue",
                (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'crm_invoice' AND j.source_id = x.id) AS "journalNumber",
                (SELECT j.id FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'crm_invoice' AND j.source_id = x.id) AS "journalId"
           FROM ${from}
          ORDER BY (x.status = 'sent') DESC, x.due_on NULLS LAST, x.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const aging = await tx.query<{ bucket: string; amount: number; count: number; currency: string }>(
        `SELECT ${AGING_SQL('x.due_on', '$2::date')} AS bucket, upper(x.currency) AS currency,
                sum(x.amount - x.amount_paid)::float AS amount, count(*)::int AS count
           FROM crm_invoices x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'sent'
          GROUP BY 1, 2`,
        [workspaceId, asOf],
      );
      return { currency: scope.settings.baseCurrency, asOf, aging, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async payables(actor: Actor, workspaceId: string, query: z.infer<typeof subledgerQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.payables);
      const asOf = query.asOf ?? todayIso();
      const page = pageFrom(query);
      const p = new Params([workspaceId, asOf]);
      const open = `x.status IN ('approved','partially_paid','on_hold') AND x.kind = 'invoice'`;
      const where = ['x.workspace_id = $1', '$2::date IS NOT NULL'];
      if (query.status === 'open') where.push(open);
      else if (query.status === 'overdue') where.push(`${open} AND x.due_date < $2::date`);
      else if (query.status === 'in_review') where.push(`x.status IN ('submitted','exception','pending_approval')`);
      else if (query.status) where.push(`x.status = ${p.add(query.status)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(x.number ILIKE ${t} OR x.vendor_invoice_no ILIKE ${t} OR v.name ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const from = `scm_vendor_invoices x JOIN scm_vendors v ON v.id = x.vendor_id WHERE ${clause}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT x.id, x.number, x.vendor_invoice_no AS "vendorInvoiceNo", x.kind, v.name AS "vendorName", x.vendor_id AS "vendorId",
                x.invoice_date::text AS "invoiceDate", x.due_date::text AS "dueDate", x.total::float AS total,
                x.amount_paid::float AS "amountPaid", (x.total - x.amount_paid)::float AS outstanding, x.currency, x.status,
                x.match_status AS "matchStatus",
                CASE WHEN ${open} AND x.due_date < $2::date THEN ($2::date - x.due_date) ELSE 0 END AS "daysOverdue",
                (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'scm_invoice' AND j.source_id = x.id) AS "journalNumber",
                (SELECT j.id FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'scm_invoice' AND j.source_id = x.id) AS "journalId"
           FROM ${from}
          ORDER BY (${open}) DESC, x.due_date, x.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const aging = await tx.query<{ bucket: string; amount: number; count: number; currency: string }>(
        `SELECT ${AGING_SQL('x.due_date', '$2::date')} AS bucket, upper(x.currency) AS currency,
                sum(x.total - x.amount_paid)::float AS amount, count(*)::int AS count
           FROM scm_vendor_invoices x WHERE x.workspace_id = $1 AND ${open}
          GROUP BY 1, 2`,
        [workspaceId, asOf],
      );
      return { currency: scope.settings.baseCurrency, asOf, aging, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async expenses(actor: Actor, workspaceId: string, query: z.infer<typeof subledgerQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.expenses);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['x.workspace_id = $1', 'x.deleted_at IS NULL', `x.status <> 'draft'`];
      if (query.status) where.push(`x.status = ${p.add(query.status)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(x.category ILIKE ${t} OR x.description ILIKE ${t} OR e.first_name ILIKE ${t} OR e.last_name ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const from = `peo_expenses x JOIN peo_employees e ON e.id = x.employee_id WHERE ${clause}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT x.id, trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName", x.employee_id AS "employeeId",
                x.category, x.description, x.amount::float AS amount, x.currency, x.expense_date::text AS "expenseDate",
                x.status, x.submitted_at AS "submittedAt", x.reviewed_at AS "reviewedAt",
                (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'peo_expense' AND j.source_id = x.id) AS "journalNumber",
                (SELECT j.id FROM fin_journal_entries j WHERE j.workspace_id = $1 AND j.source_type = 'peo_expense' AND j.source_id = x.id) AS "journalId"
           FROM ${from}
          ORDER BY x.expense_date DESC, x.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const totals = await tx.query<{ status: string; currency: string; amount: number; count: number }>(
        `SELECT x.status, upper(x.currency) AS currency, sum(x.amount)::float AS amount, count(*)::int AS count
           FROM peo_expenses x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status <> 'draft'
          GROUP BY 1, 2`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, totals, ...paged(items, count?.total ?? 0, page) };
    });
  }
}
