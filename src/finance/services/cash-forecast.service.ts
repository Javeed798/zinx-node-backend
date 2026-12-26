import { z } from 'zod';

import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { addDaysIso, money, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess } from '../access.js';

export const CASH_FORECAST_SLUG = 'finance.cash-forecast';

export const forecastQuery = z.object({
  weeks: z.coerce.number().int().min(2).max(26).default(8),
  purchaseOrders: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
});

type Stream = 'receivables' | 'bills' | 'scheduled' | 'purchaseOrders' | 'expenses';
type Flow = { stream: Stream; id: string; ref: string; party: string | null; date: string; amount: number; overdue: boolean };

const STREAM_LABEL: Record<Stream, string> = {
  receivables: 'Customer invoices',
  bills: 'Vendor bills',
  scheduled: 'Scheduled vendor payments',
  purchaseOrders: 'Purchase orders not yet billed',
  expenses: 'Expense claims to reimburse',
};
const INFLOWS: readonly Stream[] = ['receivables'];
const OUTFLOWS: readonly Stream[] = ['bills', 'scheduled', 'purchaseOrders', 'expenses'];
const PO_DEFAULT_TERMS_DAYS = 30;

/**
 * Cash position projected week by week from what is already on the books or committed:
 * open customer invoices come in on their due date, vendor bills and scheduled payments
 * go out on theirs, and purchase orders not yet billed go out after delivery plus the
 * order's payment terms. Anything already overdue lands in the first week.
 */
export class CashForecastService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  async forecast(actor: Actor, workspaceId: string, query: z.infer<typeof forecastQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CASH_FORECAST_SLUG);
      const currency = scope.settings.baseCurrency.toUpperCase();
      const today = todayIso();
      const horizon = addDaysIso(today, query.weeks * 7 - 1);

      const [cash] = await tx.query<{ balance: number }>(
        `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS balance
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id
           JOIN fin_accounts a ON a.id = l.account_id
          WHERE l.workspace_id = $1 AND e.status = 'posted' AND e.entry_date <= $2::date AND a.subtype IN ('cash','bank')`,
        [workspaceId, today],
      );
      const opening = money(cash?.balance ?? 0);

      const flows = await this.flows(tx, workspaceId, currency, today, query.purchaseOrders);
      const others = await this.otherCurrencies(tx, workspaceId, currency);

      const weeks = Array.from({ length: query.weeks }, (_, i) => {
        const start = addDaysIso(today, i * 7);
        return { index: i, start, end: addDaysIso(start, 6), inflows: {} as Partial<Record<Stream, number>>, outflows: {} as Partial<Record<Stream, number>>, in: 0, out: 0, net: 0, closing: 0 };
      });
      const later = { in: 0, out: 0 };
      const overdue = { in: 0, out: 0 };
      for (const f of flows) {
        const isIn = INFLOWS.includes(f.stream);
        if (f.overdue) {
          if (isIn) overdue.in = money(overdue.in + f.amount);
          else overdue.out = money(overdue.out + f.amount);
        }
        const when = f.date < today ? today : f.date;
        if (when > horizon) {
          if (isIn) later.in = money(later.in + f.amount);
          else later.out = money(later.out + f.amount);
          continue;
        }
        const week = weeks[Math.floor((Date.parse(when) - Date.parse(today)) / (7 * 86_400_000))]!;
        const bucket = isIn ? week.inflows : week.outflows;
        bucket[f.stream] = money((bucket[f.stream] ?? 0) + f.amount);
      }
      let running = opening;
      let lowest = { balance: opening, weekStart: today };
      for (const w of weeks) {
        w.in = money(Object.values(w.inflows).reduce((s, v) => s + v, 0));
        w.out = money(Object.values(w.outflows).reduce((s, v) => s + v, 0));
        w.net = money(w.in - w.out);
        running = money(running + w.net);
        w.closing = running;
        if (running < lowest.balance) lowest = { balance: running, weekStart: w.start };
      }

      const inHorizon = flows.filter((f) => (f.date < today ? today : f.date) <= horizon);
      const top = (streams: readonly Stream[]) =>
        inHorizon
          .filter((f) => streams.includes(f.stream))
          .sort((a, b) => b.amount - a.amount)
          .slice(0, 8)
          .map((f) => ({ ...f, label: STREAM_LABEL[f.stream] }));

      return {
        currency,
        asOf: today,
        horizon,
        opening,
        closing: running,
        lowest,
        overdue,
        later,
        lastSyncedAt: scope.settings.lastSyncedAt,
        streams: [...INFLOWS, ...OUTFLOWS].map((s) => ({ key: s, label: STREAM_LABEL[s], direction: INFLOWS.includes(s) ? 'in' : 'out' })),
        weeks,
        topInflows: top(INFLOWS),
        topOutflows: top(OUTFLOWS),
        otherCurrencies: others,
      };
    });
  }

  private async flows(tx: SqlExecutor, workspaceId: string, currency: string, today: string, includePOs: boolean): Promise<Flow[]> {
    const p = [workspaceId, currency, today];
    const receivables = await tx.query<Flow>(
      `SELECT 'receivables' AS stream, x.id, x.invoice_number AS ref, c.name AS party,
              coalesce(x.due_on, coalesce(x.issued_on, x.created_at::date) + 30)::text AS date,
              (x.amount - x.amount_paid)::float AS amount, coalesce(x.due_on < $3::date, false) AS overdue
         FROM crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id
        WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'sent' AND upper(x.currency) = $2 AND x.amount - x.amount_paid > 0.005`,
      p,
    );
    const pending = `coalesce((SELECT sum(sp.amount) FROM scm_payments sp WHERE sp.invoice_id = x.id AND sp.status IN ('scheduled','processing')), 0)`;
    const bills = await tx.query<Flow>(
      `SELECT 'bills' AS stream, x.id, x.number || ' / ' || x.vendor_invoice_no AS ref, v.name AS party, x.due_date::text AS date,
              (x.total - x.amount_paid - ${pending})::float AS amount, (x.due_date < $3::date) AS overdue
         FROM scm_vendor_invoices x JOIN scm_vendors v ON v.id = x.vendor_id
        WHERE x.workspace_id = $1 AND x.kind = 'invoice' AND x.status IN ('approved','partially_paid','on_hold') AND upper(x.currency) = $2
          AND x.total - x.amount_paid - ${pending} > 0.005`,
      p,
    );
    const scheduled = await tx.query<Flow>(
      `SELECT 'scheduled' AS stream, x.invoice_id AS id, x.number AS ref, v.name AS party, coalesce(x.scheduled_for, $3::date)::text AS date,
              x.amount::float AS amount, coalesce(x.scheduled_for < $3::date, false) AS overdue
         FROM scm_payments x JOIN scm_vendors v ON v.id = x.vendor_id
        WHERE x.workspace_id = $1 AND x.status IN ('scheduled','processing') AND upper(x.currency) = $2`,
      p,
    );
    const purchaseOrders = includePOs
      ? await tx.query<Flow>(
        `SELECT 'purchaseOrders' AS stream, po.id, po.number AS ref, v.name AS party,
                (coalesce(po.expected_delivery_date, po.order_date, po.created_at::date) + coalesce(po.payment_terms_days, v.payment_terms_days, ${PO_DEFAULT_TERMS_DAYS}))::text AS date,
                sum(greatest(l.quantity - l.invoiced_qty, 0) * l.unit_price * (1 - coalesce(l.discount_pct, 0) / 100) * (1 + coalesce(l.tax_rate, 0) / 100))::float AS amount,
                false AS overdue
           FROM scm_purchase_orders po
           JOIN scm_vendors v ON v.id = po.vendor_id
           JOIN scm_po_lines l ON l.po_id = po.id
          WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND upper(po.currency) = $2
            AND po.status IN ('approved','sent','confirmed','partially_received','received')
          GROUP BY po.id, v.id
         HAVING sum(greatest(l.quantity - l.invoiced_qty, 0) * l.unit_price) > 0.005`,
        [workspaceId, currency],
      )
      : [];
    const expenses = await tx.query<Flow>(
      `SELECT 'expenses' AS stream, x.id, left(x.category || ': ' || x.description, 80) AS ref,
              trim(concat_ws(' ', e.first_name, e.last_name)) AS party, $3::text AS date, x.amount::float AS amount, false AS overdue
         FROM peo_expenses x JOIN peo_employees e ON e.id = x.employee_id
        WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'approved' AND upper(x.currency) = $2`,
      p,
    );
    return [...receivables, ...bills, ...scheduled, ...purchaseOrders, ...expenses].map((f) => ({ ...f, amount: money(f.amount) }));
  }

  /** Open items in currencies other than the books' base currency, which the forecast leaves out. */
  private async otherCurrencies(tx: SqlExecutor, workspaceId: string, currency: string) {
    return tx.query<{ currency: string; receivables: number; payables: number }>(
      `SELECT currency, sum(receivables)::float AS receivables, sum(payables)::float AS payables FROM (
         SELECT upper(currency) AS currency, (amount - amount_paid) AS receivables, 0 AS payables
           FROM crm_invoices WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'sent' AND upper(currency) <> $2
         UNION ALL
         SELECT upper(currency), 0, (total - amount_paid)
           FROM scm_vendor_invoices WHERE workspace_id = $1 AND kind = 'invoice' AND status IN ('approved','partially_paid','on_hold') AND upper(currency) <> $2
       ) t GROUP BY currency ORDER BY currency`,
      [workspaceId, currency],
    );
  }
}
