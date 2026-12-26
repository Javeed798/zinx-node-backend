/**
 * Cross-module metric catalog. Every metric is a scalar SQL expression over workspace `$1`
 * and a half-open date window [`from`, `to`) given as SQL date expressions.
 *
 * - `flow` metrics add up what happened inside the window (revenue, tickets opened).
 * - `stock` metrics are a level at the end of the window (headcount, cash). Those marked
 *   `current` have no history in the source tables and are only meaningful for "now".
 */
export type MetricUnit = 'money' | 'count' | 'percent' | 'hours' | 'score';
export type ProductKey = 'sls' | 'crm' | 'svc' | 'scm' | 'fin' | 'peo' | 'mfg' | 'wrk';

export type Metric = {
  key: string;
  label: string;
  description: string;
  module: string;
  product: ProductKey;
  /** Nav slug the viewer needs READ on. */
  slug: string;
  unit: MetricUnit;
  better: 'up' | 'down';
  kind: 'flow' | 'stock';
  current?: boolean;
  sql: (from: string, to: string) => string;
};

const within = (col: string, from: string, to: string) => `${col} >= ${from} AND ${col} < ${to}`;
const ratio = (num: string, den: string) => `(CASE WHEN (${den}) > 0 THEN 100.0 * (${num}) / (${den}) END)`;

const salesRevenue = (from: string, to: string) => `(
  coalesce((SELECT sum(coalesce(x.subtotal, x.amount)) FROM crm_invoices x
             WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('sent','paid')
               AND ${within('coalesce(x.issued_on, x.created_at::date)', from, to)}), 0)
  - coalesce((SELECT sum(n.subtotal) FROM sls_credit_notes n
               WHERE n.workspace_id = $1 AND n.status = 'issued' AND ${within('n.issued_on', from, to)}), 0))`;

const openAr = `coalesce((SELECT sum(x.amount - x.amount_paid) FROM crm_invoices x
  WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'sent'), 0)`;

const dealsClosed = (status: string, from: string, to: string, agg = 'count(*)') =>
  `coalesce((SELECT ${agg} FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = '${status}'
     AND ${within('d.closed_at', from, to)}), 0)`;

const ledger = (types: string, sign: string, from: string, to: string) => `coalesce((SELECT sum(${sign})
  FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id JOIN fin_accounts a ON a.id = l.account_id
  WHERE e.workspace_id = $1 AND e.status = 'posted' AND a.account_type IN (${types}) AND ${within('e.entry_date', from, to)}), 0)`;

const ticketsResolved = (from: string, to: string, extra = 'true') => `(SELECT count(*) FROM svc_tickets t
  WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.resolved_at IS NOT NULL AND ${within('t.resolved_at', from, to)} AND ${extra})`;

const mfgCompleted = (from: string, to: string, agg: string, extra = 'true') => `(SELECT ${agg} FROM mfg_production_orders o
  WHERE o.workspace_id = $1 AND o.status = 'completed' AND ${within('o.completed_at', from, to)} AND ${extra})`;

const headcountAt = (at: string) => `(SELECT count(*) FROM peo_employees p
  WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.status <> 'pending'
    AND p.join_date < ${at} AND (p.leave_date IS NULL OR p.leave_date >= ${at}))`;

export const METRICS: readonly Metric[] = [
  // ---- sales
  {
    key: 'sales.revenue', label: 'Revenue', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'money', better: 'up', kind: 'flow',
    description: 'Invoiced net of tax, less credit notes',
    sql: salesRevenue,
  },
  {
    key: 'sales.bookings', label: 'Orders booked', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'money', better: 'up', kind: 'flow',
    description: 'Value of sales orders confirmed in the period',
    sql: (from, to) => `coalesce((SELECT sum(o.total) FROM sls_orders o WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed')
      AND ${within('o.order_date', from, to)}), 0)`,
  },
  {
    key: 'sales.collections', label: 'Cash collected', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'money', better: 'up', kind: 'flow',
    description: 'Customer payments received',
    sql: (from, to) => `coalesce((SELECT sum(p.amount) FROM sls_payments p WHERE p.workspace_id = $1 AND p.status = 'recorded'
      AND p.method <> 'credit_note' AND ${within('p.received_on', from, to)}), 0)`,
  },
  {
    key: 'sales.receivable', label: 'Receivable', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'money', better: 'down', kind: 'stock', current: true,
    description: 'Open customer invoices right now',
    sql: () => openAr,
  },
  {
    key: 'sales.overdue_share', label: 'Overdue share', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'percent', better: 'down', kind: 'stock', current: true,
    description: 'Share of receivables past their due date',
    sql: () => ratio(`coalesce((SELECT sum(x.amount - x.amount_paid) FROM crm_invoices x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL
      AND x.status = 'sent' AND x.due_on < current_date), 0)`, openAr),
  },
  {
    key: 'sales.return_rate', label: 'Return rate', module: 'Sales', product: 'sls', slug: 'sales.dashboard', unit: 'percent', better: 'down', kind: 'flow',
    description: 'Goods returned as a share of revenue',
    sql: (from, to) => ratio(`coalesce((SELECT sum(r.subtotal) FROM sls_returns r WHERE r.workspace_id = $1 AND r.status IN ('received','credited')
      AND ${within('r.received_at', from, to)}), 0)`, salesRevenue(from, to)),
  },

  // ---- crm
  {
    key: 'crm.won_value', label: 'Deals won', module: 'CRM', product: 'crm', slug: 'crm.analytics.pipeline', unit: 'money', better: 'up', kind: 'flow',
    description: 'Value of deals closed won',
    sql: (from, to) => dealsClosed('won', from, to, 'sum(d.amount)'),
  },
  {
    key: 'crm.win_rate', label: 'Win rate', module: 'CRM', product: 'crm', slug: 'crm.analytics.pipeline', unit: 'percent', better: 'up', kind: 'flow',
    description: 'Won deals out of all deals closed',
    sql: (from, to) => ratio(dealsClosed('won', from, to), `${dealsClosed('won', from, to)} + ${dealsClosed('lost', from, to)}`),
  },
  {
    key: 'crm.new_deals', label: 'New deals', module: 'CRM', product: 'crm', slug: 'crm.analytics.pipeline', unit: 'count', better: 'up', kind: 'flow',
    description: 'Deals created',
    sql: (from, to) => `(SELECT count(*) FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND ${within('d.created_at', from, to)})`,
  },
  {
    key: 'crm.pipeline', label: 'Open pipeline', module: 'CRM', product: 'crm', slug: 'crm.analytics.pipeline', unit: 'money', better: 'up', kind: 'stock', current: true,
    description: 'Value of open deals, weighted by probability',
    sql: () => `coalesce((SELECT sum(d.amount * d.probability / 100.0) FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
      AND d.archived_at IS NULL AND d.status = 'open'), 0)`,
  },

  // ---- service
  {
    key: 'service.tickets_opened', label: 'Tickets opened', module: 'Service', product: 'svc', slug: 'service.dashboard', unit: 'count', better: 'down', kind: 'flow',
    description: 'New customer tickets',
    sql: (from, to) => `(SELECT count(*) FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND ${within('t.created_at', from, to)})`,
  },
  {
    key: 'service.resolution_hours', label: 'Time to resolve', module: 'Service', product: 'svc', slug: 'service.dashboard', unit: 'hours', better: 'down', kind: 'flow',
    description: 'Average business clock from open to resolved, excluding time pending',
    sql: (from, to) => `(SELECT avg(greatest(extract(epoch FROM t.resolved_at - t.created_at) / 3600.0 - t.paused_minutes / 60.0, 0)) FROM svc_tickets t
      WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.resolved_at IS NOT NULL AND ${within('t.resolved_at', from, to)})`,
  },
  {
    key: 'service.sla_met', label: 'Resolved within SLA', module: 'Service', product: 'svc', slug: 'service.dashboard', unit: 'percent', better: 'up', kind: 'flow',
    description: 'Tickets resolved before their resolution target',
    sql: (from, to) => ratio(ticketsResolved(from, to, 't.resolved_at <= t.resolution_due_at'), ticketsResolved(from, to, 't.resolution_due_at IS NOT NULL')),
  },
  {
    key: 'service.csat', label: 'Customer satisfaction', module: 'Service', product: 'svc', slug: 'service.dashboard', unit: 'score', better: 'up', kind: 'flow',
    description: 'Average rating (1–5) on tickets resolved',
    sql: (from, to) => `(SELECT avg(t.satisfaction) FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.satisfaction IS NOT NULL
      AND ${within('t.resolved_at', from, to)})`,
  },
  {
    key: 'service.backlog', label: 'Open tickets', module: 'Service', product: 'svc', slug: 'service.dashboard', unit: 'count', better: 'down', kind: 'stock', current: true,
    description: 'Tickets not yet resolved',
    sql: () => `(SELECT count(*) FROM svc_tickets t WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND t.status IN ('new','open','pending'))`,
  },

  // ---- supply
  {
    key: 'supply.spend', label: 'Purchase spend', module: 'Supply Chain', product: 'scm', slug: 'supply.purchase-orders', unit: 'money', better: 'down', kind: 'flow',
    description: 'Value of purchase orders approved and sent to vendors',
    sql: (from, to) => `coalesce((SELECT sum(o.total) FROM scm_purchase_orders o WHERE o.workspace_id = $1
      AND o.status NOT IN ('draft','pending_approval','rejected','cancelled') AND ${within('o.order_date', from, to)}), 0)`,
  },
  {
    key: 'supply.inventory_value', label: 'Inventory value', module: 'Supply Chain', product: 'scm', slug: 'supply.stock', unit: 'money', better: 'down', kind: 'stock', current: true,
    description: 'Value of stock on hand',
    sql: () => `coalesce((SELECT sum(b.value) FROM scm_stock_balances b WHERE b.workspace_id = $1), 0)`,
  },

  // ---- finance
  {
    key: 'finance.net_income', label: 'Net income', module: 'Finance', product: 'fin', slug: 'finance.reports', unit: 'money', better: 'up', kind: 'flow',
    description: 'Revenue less expenses posted to the ledger',
    sql: (from, to) => `(${ledger(`'revenue'`, 'l.credit - l.debit', from, to)} - ${ledger(`'expense'`, 'l.debit - l.credit', from, to)})`,
  },
  {
    key: 'finance.expenses', label: 'Expenses', module: 'Finance', product: 'fin', slug: 'finance.reports', unit: 'money', better: 'down', kind: 'flow',
    description: 'Expenses posted to the ledger',
    sql: (from, to) => ledger(`'expense'`, 'l.debit - l.credit', from, to),
  },
  {
    key: 'finance.cash', label: 'Cash and bank', module: 'Finance', product: 'fin', slug: 'finance.reports', unit: 'money', better: 'up', kind: 'stock',
    description: 'Balance of cash and bank accounts',
    sql: (_from, to) => `coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id
      JOIN fin_accounts a ON a.id = l.account_id
      WHERE e.workspace_id = $1 AND e.status = 'posted' AND a.system_key IN ('cash','bank') AND e.entry_date < ${to}), 0)`,
  },

  // ---- people
  {
    key: 'people.headcount', label: 'Headcount', module: 'People', product: 'peo', slug: 'people.headcount', unit: 'count', better: 'up', kind: 'stock',
    description: 'Employees on the books',
    sql: (_from, to) => headcountAt(to),
  },
  {
    key: 'people.hires', label: 'Hires', module: 'People', product: 'peo', slug: 'people.headcount', unit: 'count', better: 'up', kind: 'flow',
    description: 'Employees who joined',
    sql: (from, to) => `(SELECT count(*) FROM peo_employees p WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.status <> 'pending'
      AND ${within('p.join_date', from, to)})`,
  },
  {
    key: 'people.attrition', label: 'Attrition', module: 'People', product: 'peo', slug: 'people.headcount', unit: 'percent', better: 'down', kind: 'flow',
    description: 'Leavers as a share of headcount at the start',
    sql: (from, to) => ratio(`(SELECT count(*) FROM peo_employees p WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND ${within('p.leave_date', from, to)})`,
      headcountAt(from)),
  },

  // ---- manufacturing
  {
    key: 'mfg.orders_completed', label: 'Production orders done', module: 'Manufacturing', product: 'mfg', slug: 'manufacturing.dashboard', unit: 'count', better: 'up', kind: 'flow',
    description: 'Production orders completed',
    sql: (from, to) => mfgCompleted(from, to, 'count(*)'),
  },
  {
    key: 'mfg.output_value', label: 'Production output', module: 'Manufacturing', product: 'mfg', slug: 'manufacturing.dashboard', unit: 'money', better: 'up', kind: 'flow',
    description: 'Value of finished goods produced',
    sql: (from, to) => `coalesce(${mfgCompleted(from, to, 'sum(o.output_value)')}, 0)`,
  },
  {
    key: 'mfg.on_time', label: 'Production on time', module: 'Manufacturing', product: 'mfg', slug: 'manufacturing.dashboard', unit: 'percent', better: 'up', kind: 'flow',
    description: 'Orders completed by their due date',
    sql: (from, to) => ratio(mfgCompleted(from, to, 'count(*)', 'o.completed_at::date <= o.due_date'), mfgCompleted(from, to, 'count(*)', 'o.due_date IS NOT NULL')),
  },
  {
    key: 'mfg.scrap_rate', label: 'Scrap rate', module: 'Manufacturing', product: 'mfg', slug: 'manufacturing.dashboard', unit: 'percent', better: 'down', kind: 'flow',
    description: 'Scrapped out of everything produced',
    sql: (from, to) => ratio(`coalesce(${mfgCompleted(from, to, 'sum(o.scrapped_qty)')}, 0)`,
      `coalesce(${mfgCompleted(from, to, 'sum(o.produced_qty + o.scrapped_qty)')}, 0)`),
  },

  // ---- work
  {
    key: 'work.tasks_completed', label: 'Tasks completed', module: 'Work', product: 'wrk', slug: 'work.tasks', unit: 'count', better: 'up', kind: 'flow',
    description: 'Project tasks finished',
    sql: (from, to) => `(SELECT count(*) FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id
      WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND ${within('t.completed_at', from, to)})`,
  },
  {
    key: 'work.overdue_tasks', label: 'Overdue tasks', module: 'Work', product: 'wrk', slug: 'work.tasks', unit: 'count', better: 'down', kind: 'stock', current: true,
    description: 'Open tasks past their due date',
    sql: () => `(SELECT count(*) FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id
      WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND t.deleted_at IS NULL AND t.completed_at IS NULL AND t.due_on < current_date)`,
  },
];

export const METRIC_BY_KEY = new Map(METRICS.map((m) => [m.key, m]));
export const METRIC_KEYS = METRICS.map((m) => m.key) as [string, ...string[]];
