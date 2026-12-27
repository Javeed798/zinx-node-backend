import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { applyInvoiceTax } from '../../finance/invoice-tax.js';
import { createRevenueSchedule, daysInclusive } from '../../finance/revenue.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { addDaysIso, contains, money, nextNumber, pageFrom, paged, Params, todayIso } from '../../supply/common.js';
import { auditOf } from '../../supply/context.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, priceLine, SLS_PREFIXES, SLS_SLUGS as S, slsAudit, totals } from '../common.js';
import { autoApplyCreditNote, issueCreditNote } from './credit-notes.service.js';

export const INTERVALS = ['month', 'quarter', 'year'] as const;
export const SUB_STATUSES = ['draft', 'active', 'paused', 'cancelled', 'expired'] as const;
type Interval = (typeof INTERVALS)[number];
type SubStatus = (typeof SUB_STATUSES)[number];
const STEP: Record<Interval, number> = { month: 1, quarter: 3, year: 12 };
/** Most periods one billing run will catch up per subscription, so a long-dormant backdated contract can't flood the ledger. */
const MAX_CATCH_UP = 24;

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const uuid = z.string().uuid().nullable().optional();
const date = z.string().regex(ISO_DATE);

const subLine = z.object({
  itemId: uuid,
  description: z.string().trim().max(500).optional(),
  quantity: z.coerce.number().gt(0).max(1e9),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  taxRate: z.coerce.number().min(0).max(100).nullable().optional(),
});
export const subscriptionBody = z.object({
  companyId: z.string().uuid(),
  contactId: uuid,
  name: z.string().trim().min(1).max(200),
  billingInterval: z.enum(INTERVALS).default('month'),
  startDate: date.optional(),
  termMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
  autoRenew: z.boolean().default(true),
  renewalUpliftPct: z.coerce.number().min(-100).max(100).default(0),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).optional(),
  ownerUserId: uuid,
  notes: text(4000),
  lines: z.array(subLine).min(1).max(100),
  activate: z.boolean().default(false),
});
export const subscriptionPatch = z.object({
  companyId: z.string().uuid().optional(),
  contactId: uuid,
  name: z.string().trim().min(1).max(200).optional(),
  billingInterval: z.enum(INTERVALS).optional(),
  startDate: date.optional(),
  termMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
  autoRenew: z.boolean().optional(),
  renewalUpliftPct: z.coerce.number().min(-100).max(100).optional(),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).optional(),
  ownerUserId: uuid,
  notes: text(4000),
});
export const subscriptionLinesBody = z.object({
  lines: z.array(subLine).min(1).max(100),
  note: text(500),
  /** Bill or credit the difference for the rest of the period already invoiced. */
  prorate: z.boolean().default(true),
  effectiveDate: date.optional(),
});
export const subscriptionListQuery = z.object({
  status: z.enum([...SUB_STATUSES, 'live', 'renewals', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const cancelSubBody = z.object({
  when: z.enum(['now', 'period_end']),
  reason: z.string().trim().min(3).max(1000),
  /** On an immediate cancellation, credit the customer for the paid days after today. */
  creditUnused: z.boolean().default(false),
});
export const resumeSubBody = z.object({ resumeOn: date.optional() });
export const renewSubBody = z.object({ upliftPct: z.coerce.number().min(-100).max(100).optional() });
export const billingRunBody = z.object({ asOf: date.optional(), subscriptionIds: z.array(z.string().uuid()).min(1).max(500).optional() });
export const billingPreviewQuery = z.object({ asOf: date.optional() });
export const subFromQuoteBody = z.object({
  quoteId: z.string().uuid(),
  billingInterval: z.enum(INTERVALS).default('month'),
  startDate: date.optional(),
  termMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
  autoRenew: z.boolean().default(true),
  activate: z.boolean().default(false),
});
export const subLookupQuery = z.object({ q: z.string().trim().max(200).optional() });

type Sub = {
  id: string;
  number: string;
  status: SubStatus;
  companyId: string;
  contactId: string | null;
  dealId: string | null;
  name: string;
  interval: Interval;
  startDate: string;
  anchorDate: string;
  cycle: number;
  nextBillDate: string | null;
  termMonths: number | null;
  termEnd: string | null;
  autoRenew: boolean;
  upliftPct: number;
  paymentTermsDays: number;
  currency: string;
  mrr: number;
  cancelAt: string | null;
  ownerUserId: string | null;
};
type LineInput = z.infer<typeof subLine>;
type Line = { itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number; taxRate: number };

/** `iso` plus whole months, clamped to the month's last day (31 Jan + 1 month = 28/29 Feb). */
export function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/** Recurring revenue per month from a set of lines billed every `interval`, before tax. */
export function mrrOf(lines: readonly Line[], interval: Interval): number {
  return money(lines.reduce((s, l) => s + priceLine(l).net, 0) / STEP[interval]);
}

function termEndOf(start: string, termMonths: number | null | undefined): string | null {
  return termMonths ? addDaysIso(addMonthsIso(start, termMonths), -1) : null;
}

type Amounts = { net: number; tax: number; total: number };
type RatePart = { taxRate: number; net: number; tax: number };
export type Proration = {
  period: { invoiceId: string; periodStart: string; periodEnd: string };
  from: string;
  to: string;
  days: number;
  periodDays: number;
  factor: number;
  charges: RatePart[];
  credits: RatePart[];
  charge: Amounts;
  credit: Amounts;
};

function netByRate(lines: readonly Line[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of lines) out.set(l.taxRate, money((out.get(l.taxRate) ?? 0) + priceLine(l).net));
  return out;
}

function sum(parts: readonly RatePart[]): Amounts {
  const net = money(parts.reduce((s, p) => s + p.net, 0));
  const tax = money(parts.reduce((s, p) => s + p.tax, 0));
  return { net, tax, total: money(net + tax) };
}

/**
 * What changing `before` to `after` from `from` costs for the rest of a period already billed: the difference
 * in net per tax rate, scaled by the share of days left. Increases are charged, decreases credited.
 */
export function prorationOf(
  before: readonly Line[], after: readonly Line[], period: Proration['period'], from: string,
): Proration {
  const days = daysInclusive(from, period.periodEnd);
  const periodDays = daysInclusive(period.periodStart, period.periodEnd);
  const factor = days / periodDays;
  const was = netByRate(before);
  const now = netByRate(after);
  const charges: RatePart[] = [];
  const credits: RatePart[] = [];
  for (const rate of [...new Set([...was.keys(), ...now.keys()])].sort((a, b) => a - b)) {
    const diff = money(((now.get(rate) ?? 0) - (was.get(rate) ?? 0)) * factor);
    if (diff === 0) continue;
    const net = Math.abs(diff);
    (diff > 0 ? charges : credits).push({ taxRate: rate, net, tax: money(net * (rate / 100)) });
  }
  return { period, from, to: period.periodEnd, days, periodDays, factor: Math.round(factor * 10000) / 10000, charges, credits, charge: sum(charges), credit: sum(credits) };
}

const USER_NAME = (u: string) => `nullif(trim(concat_ws(' ', ${u}.first_name, ${u}.last_name)), '')`;
const LIVE_INVOICE = (v: string) => `${v}.status <> 'void' AND ${v}.deleted_at IS NULL`;

/**
 * Subscriptions: contracted recurring charges billed in advance every month, quarter or year into ordinary
 * Sales invoices (so Finance posts them like any other). Terms renew automatically with an optional price
 * uplift, cancellations can wait for the period end, and every change to MRR is recorded as a movement.
 */
export class SubscriptionsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.access.scope(tx, actor, workspaceId, S.subscriptions, [S.subscriptions, S.invoices]);
  }

  // ---- lookups

  async customers(actor: Actor, workspaceId: string, query: z.infer<typeof subLookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const p = new Params([workspaceId]);
      const where = ['c.workspace_id = $1', 'c.deleted_at IS NULL', 'c.archived_at IS NULL'];
      if (query.q) where.push(`c.name ILIKE ${p.add(contains(query.q))}`);
      return tx.query(
        `SELECT c.id, c.name, c.lifecycle_status AS "lifecycleStatus", t.payment_terms_days AS "paymentTermsDays",
                (SELECT json_agg(json_build_object('id', ct.id, 'name', ${USER_NAME('ct')}, 'email', ct.email) ORDER BY ct.first_name)
                   FROM crm_contacts ct WHERE ct.company_id = c.id AND ct.deleted_at IS NULL AND ct.archived_at IS NULL) AS contacts
           FROM crm_companies c LEFT JOIN sls_customer_terms t ON t.company_id = c.id
          WHERE ${where.join(' AND ')} ORDER BY (c.lifecycle_status = 'customer') DESC, c.name LIMIT 50`,
        p.values,
      );
    });
  }

  async items(actor: Actor, workspaceId: string, query: z.infer<typeof subLookupQuery>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const p = new Params([workspaceId]);
      const where = ['i.workspace_id = $1', 'i.deleted_at IS NULL', 'i.is_active', `i.item_type <> 'asset'`];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(i.name ILIKE ${t} OR i.sku ILIKE ${t})`);
      }
      return tx.query(
        `SELECT i.id, i.sku, i.name, i.item_type AS "itemType", i.tax_rate::float AS "taxRate",
                coalesce((SELECT cp.unit_price FROM crm_products cp WHERE cp.workspace_id = $1 AND cp.deleted_at IS NULL AND cp.active
                            AND lower(cp.sku) = lower(i.sku) ORDER BY cp.updated_at DESC LIMIT 1),
                         (SELECT sl.unit_price FROM sls_subscription_lines sl WHERE sl.item_id = i.id ORDER BY sl.id DESC LIMIT 1))::float AS "unitPrice"
           FROM scm_items i WHERE ${where.join(' AND ')}
          ORDER BY (i.item_type = 'service') DESC, i.name LIMIT 50`,
        p.values,
      );
    });
  }

  /** Accepted CRM quotes with a customer that have not been turned into a subscription yet. */
  async quotes(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      return tx.query(
        `SELECT q.id, q.number, q.name, q.total::float AS total, q.subtotal::float AS subtotal, q.currency, c.name AS "companyName",
                q.signed_at AS "signedAt"
           FROM crm_quotes q JOIN crm_companies c ON c.id = q.company_id
          WHERE q.workspace_id = $1 AND q.status = 'accepted' AND q.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM sls_subscriptions s WHERE s.quote_id = q.id AND s.status <> 'cancelled')
          ORDER BY coalesce(q.signed_at, q.updated_at) DESC LIMIT 50`,
        [workspaceId],
      );
    });
  }

  // ---- reads

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof subscriptionListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['s.workspace_id = $1'];
      const status = query.status ?? 'live';
      if (status === 'live') where.push(`s.status IN ('active','paused')`);
      else if (status === 'renewals') where.push(`s.status = 'active' AND s.term_end IS NOT NULL AND s.term_end <= current_date + 90`);
      else if (status !== 'all') where.push(`s.status = ${p.add(status)}`);
      if (query.companyId) where.push(`s.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(s.number ILIKE ${t} OR s.name ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sls_subscriptions s JOIN crm_companies c ON c.id = s.company_id WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query(
        `SELECT s.id, s.number, s.name, s.status, s.company_id AS "companyId", c.name AS "customerName",
                s.billing_interval AS "billingInterval", s.start_date::text AS "startDate", s.next_bill_date::text AS "nextBillDate",
                s.term_end::text AS "termEnd", s.auto_renew AS "autoRenew", s.cancel_at::text AS "cancelAt", s.mrr::float AS mrr,
                s.currency, ${USER_NAME('u')} AS "ownerName",
                (s.status = 'active' AND s.term_end IS NOT NULL AND s.term_end <= current_date + 90) AS "renewalDue",
                (s.status = 'active' AND s.next_bill_date <= current_date) AS "billingDue"
           FROM sls_subscriptions s JOIN crm_companies c ON c.id = s.company_id LEFT JOIN core_users u ON u.id = s.owner_user_id
          WHERE ${clause}
          ORDER BY (s.status IN ('cancelled','expired')), s.next_bill_date NULLS LAST, s.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), ...this.caps(scope), ...paged(items, count?.total ?? 0, page) };
    });
  }

  private caps(scope: SupplyScope) {
    return {
      canCreate: this.access.can(scope, S.subscriptions, AccessLevel.WRITE),
      canManage: this.access.can(scope, S.subscriptions, AccessLevel.UPDATE),
      canBill: this.access.can(scope, S.subscriptions, AccessLevel.UPDATE) && this.access.can(scope, S.invoices, AccessLevel.WRITE),
    };
  }

  /** Recurring-revenue health: MRR/ARR, this month's movements, churn, renewals coming up and what billing will raise. */
  async metrics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [head] = await tx.query<{ mrr: number; active: number; customers: number; paused: number; dueNow: number; autoRenewPct: number | null }>(
        `SELECT coalesce(sum(mrr) FILTER (WHERE status = 'active'), 0)::float AS mrr,
                count(*) FILTER (WHERE status = 'active')::int AS active,
                count(DISTINCT company_id) FILTER (WHERE status = 'active')::int AS customers,
                count(*) FILTER (WHERE status = 'paused')::int AS paused,
                count(*) FILTER (WHERE status = 'active' AND next_bill_date <= current_date)::int AS "dueNow",
                round(100.0 * count(*) FILTER (WHERE status = 'active' AND auto_renew) / nullif(count(*) FILTER (WHERE status = 'active'), 0), 1)::float AS "autoRenewPct"
           FROM sls_subscriptions WHERE workspace_id = $1`,
        [workspaceId],
      );
      const movements = await tx.query<{ month: string; new: number; expansion: number; contraction: number; churn: number }>(
        `SELECT to_char(m.month, 'YYYY-MM') AS month,
                coalesce(sum(CASE WHEN e.kind = 'activated' THEN e.mrr_after END), 0)::float AS new,
                coalesce(sum(CASE WHEN e.kind IN ('amended','renewed','resumed') AND e.mrr_after > e.mrr_before THEN e.mrr_after - e.mrr_before END), 0)::float AS expansion,
                coalesce(sum(CASE WHEN e.kind IN ('amended','renewed','paused') AND e.mrr_after < e.mrr_before THEN e.mrr_before - e.mrr_after END), 0)::float AS contraction,
                coalesce(sum(CASE WHEN e.kind IN ('cancelled','expired') THEN e.mrr_before END), 0)::float AS churn
           FROM generate_series(date_trunc('month', current_date) - interval '11 months', date_trunc('month', current_date), interval '1 month') m(month)
           LEFT JOIN sls_subscription_events e ON e.workspace_id = $1 AND date_trunc('month', e.effective_on) = m.month
          GROUP BY m.month ORDER BY m.month`,
        [workspaceId],
      );
      const current = movements[movements.length - 1] ?? { new: 0, expansion: 0, contraction: 0, churn: 0 };
      const netNew = money(current.new + current.expansion - current.contraction - current.churn);
      const mrr = head?.mrr ?? 0;
      const startMrr = money(mrr - netNew);
      const renewals = await tx.query(
        `SELECT s.id, s.number, s.name, c.name AS "customerName", s.term_end::text AS "termEnd", s.auto_renew AS "autoRenew",
                s.renewal_uplift_pct::float AS "upliftPct", s.mrr::float AS mrr, (s.term_end - current_date) AS "daysLeft"
           FROM sls_subscriptions s JOIN crm_companies c ON c.id = s.company_id
          WHERE s.workspace_id = $1 AND s.status = 'active' AND s.term_end IS NOT NULL AND s.term_end <= current_date + 90
          ORDER BY s.term_end LIMIT 10`,
        [workspaceId],
      );
      const [upcoming] = await tx.query<{ count: number; amount: number }>(
        `SELECT count(DISTINCT s.id)::int AS count,
                coalesce(sum(round(l.quantity * l.unit_price * (1 - l.discount_pct / 100), 2) * (1 + l.tax_rate / 100)), 0)::float AS amount
           FROM sls_subscriptions s JOIN sls_subscription_lines l ON l.subscription_id = s.id
          WHERE s.workspace_id = $1 AND s.status = 'active' AND s.next_bill_date <= current_date + 30
            AND (s.cancel_at IS NULL OR s.next_bill_date < s.cancel_at)`,
        [workspaceId],
      );
      const [billed] = await tx.query<{ amount: number }>(
        `SELECT coalesce(sum(v.amount), 0)::float AS amount FROM sls_subscription_invoices si JOIN crm_invoices v ON v.id = si.invoice_id
          WHERE si.workspace_id = $1 AND ${LIVE_INVOICE('v')} AND v.issued_on >= date_trunc('month', current_date)`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        mrr,
        arr: money(mrr * 12),
        active: head?.active ?? 0,
        paused: head?.paused ?? 0,
        customers: head?.customers ?? 0,
        arpa: head?.customers ? money(mrr / head.customers) : 0,
        autoRenewPct: head?.autoRenewPct ?? null,
        dueNow: head?.dueNow ?? 0,
        thisMonth: { ...current, netNew, churnRate: startMrr > 0 ? money((current.churn / startMrr) * 100) : 0 },
        movements,
        renewals,
        upcoming: { count: upcoming?.count ?? 0, amount: money(upcoming?.amount ?? 0) },
        billedThisMonth: billed?.amount ?? 0,
        ...this.caps(scope),
      };
    });
  }

  async subscription(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => this.load(tx, await this.scope(tx, actor, workspaceId), id));
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT s.id, s.number, s.name, s.status, s.company_id AS "companyId", c.name AS "customerName", s.contact_id AS "contactId",
              ${USER_NAME('ct')} AS "contactName", s.quote_id AS "quoteId", q.number AS "quoteNumber", s.deal_id AS "dealId", d.name AS "dealName",
              s.billing_interval AS "billingInterval", s.start_date::text AS "startDate", s.next_bill_date::text AS "nextBillDate",
              s.term_months AS "termMonths", s.term_end::text AS "termEnd", s.auto_renew AS "autoRenew",
              s.renewal_uplift_pct::float AS "renewalUpliftPct", s.payment_terms_days AS "paymentTermsDays", s.currency,
              s.mrr::float AS mrr, s.cancel_at::text AS "cancelAt", s.cancel_reason AS "cancelReason",
              s.activated_at AS "activatedAt", s.paused_at AS "pausedAt", s.ended_at AS "endedAt", s.notes,
              s.owner_user_id AS "ownerUserId", ${USER_NAME('u')} AS "ownerName", s.created_at AS "createdAt"
         FROM sls_subscriptions s
         JOIN crm_companies c ON c.id = s.company_id
         LEFT JOIN crm_contacts ct ON ct.id = s.contact_id
         LEFT JOIN crm_quotes q ON q.id = s.quote_id
         LEFT JOIN crm_deals d ON d.id = s.deal_id
         LEFT JOIN core_users u ON u.id = s.owner_user_id
        WHERE s.id = $1 AND s.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const sub = rows[0];
    if (!sub) throw new NotFoundError('Subscription', id);
    const lines = await this.lineRows(tx, id);
    const perCycle = totals(lines);
    const invoices = await tx.query(
      `SELECT v.id, v.invoice_number AS number, v.status, v.amount::float AS amount, v.amount_paid::float AS "amountPaid", si.kind,
              si.period_start::text AS "periodStart", si.period_end::text AS "periodEnd", v.issued_on::text AS "issuedOn", v.due_on::text AS "dueOn"
         FROM sls_subscription_invoices si JOIN crm_invoices v ON v.id = si.invoice_id
        WHERE si.subscription_id = $1 AND v.deleted_at IS NULL ORDER BY si.period_start DESC, si.created_at DESC LIMIT 100`,
      [id],
    );
    const events = await tx.query(
      `SELECT e.id, e.kind, e.mrr_before::float AS "mrrBefore", e.mrr_after::float AS "mrrAfter", e.effective_on::text AS "effectiveOn",
              e.note, e.data, e.created_at AS "createdAt", ${USER_NAME('u')} AS actor
         FROM sls_subscription_events e LEFT JOIN core_users u ON u.id = e.actor_user_id
        WHERE e.subscription_id = $1 ORDER BY e.created_at DESC LIMIT 100`,
      [id],
    );
    const creditNotes = await tx.query(
      `SELECT n.id, n.number, n.status, n.total::float AS total, n.amount_applied::float AS "amountApplied", n.reason, n.issued_on::text AS "issuedOn"
         FROM sls_credit_notes n WHERE n.subscription_id = $1 ORDER BY n.created_at DESC LIMIT 100`,
      [id],
    );
    const [revenue] = await tx.query<{ deferred: number; recognized: number }>(
      `SELECT coalesce(sum(l.amount) FILTER (WHERE l.recognized_on IS NULL), 0)::float AS deferred,
              coalesce(sum(l.amount) FILTER (WHERE l.recognized_on IS NOT NULL), 0)::float AS recognized
         FROM fin_rev_schedules r JOIN fin_rev_schedule_lines l ON l.schedule_id = r.id
        WHERE r.subscription_id = $1 AND r.status <> 'cancelled'`,
      [id],
    );
    const raw = await this.lock(tx, scope.workspaceId, id, false);
    return {
      ...sub,
      creditNotes,
      revenue: { deferred: revenue?.deferred ?? 0, recognized: revenue?.recognized ?? 0 },
      lines: lines.map((l, i) => ({ ...l, lineNo: i + 1, net: priceLine(l).net, tax: priceLine(l).tax })),
      perCycle,
      invoices,
      events,
      schedule: this.schedule(raw, 6),
      ...this.caps(scope),
    };
  }

  /** The next bill dates the current settings lead to, with where the term renews or stops. */
  private schedule(sub: Sub, count: number) {
    if (!['active', 'draft'].includes(sub.status)) return [];
    const out: { periodStart: string; periodEnd: string; note: 'renews' | 'ends' | null }[] = [];
    let cycle = sub.status === 'draft' ? 0 : sub.cycle;
    const anchor = sub.status === 'draft' ? sub.startDate : sub.anchorDate;
    let termEnd = sub.status === 'draft' ? termEndOf(sub.startDate, sub.termMonths) : sub.termEnd;
    for (let i = 0; i < count; i++) {
      const start = addMonthsIso(anchor, cycle * STEP[sub.interval]);
      if (sub.cancelAt && start >= sub.cancelAt) break;
      let note: 'renews' | 'ends' | null = null;
      if (termEnd && start > termEnd) {
        if (!sub.autoRenew || !sub.termMonths) break;
        termEnd = addDaysIso(addMonthsIso(addDaysIso(termEnd, 1), sub.termMonths), -1);
        note = 'renews';
      }
      const end = addDaysIso(addMonthsIso(anchor, (cycle + 1) * STEP[sub.interval]), -1);
      if (termEnd && end >= termEnd && (!sub.autoRenew || !sub.termMonths)) note = 'ends';
      out.push({ periodStart: start, periodEnd: end, note });
      cycle++;
    }
    return out;
  }

  // ---- writes

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof subscriptionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const id = await this.insert(tx, scope, body, {});
      if (body.activate) await this.activateIn(tx, scope, id);
      return this.load(tx, scope, id);
    });
  }

  /** Starts a draft subscription from an accepted quote: its chosen lines, discounts and tax. */
  async fromQuote(actor: Actor, workspaceId: string, body: z.infer<typeof subFromQuoteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [quote] = await tx.query<{ id: string; name: string; status: string; companyId: string | null; contactId: string | null; dealId: string | null; ownerUserId: string | null; taxRate: number }>(
        `SELECT id, name, status, company_id AS "companyId", contact_id AS "contactId", deal_id AS "dealId", owner_user_id AS "ownerUserId",
                tax_rate::float AS "taxRate"
           FROM crm_quotes WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [body.quoteId, workspaceId],
      );
      if (!quote) throw new NotFoundError('Quote', body.quoteId);
      if (quote.status !== 'accepted') throw new ConflictError('SLS_QUOTE_NOT_ACCEPTED', 'Only an accepted quote can start a subscription');
      if (!quote.companyId) throw new ValidationError({ quoteId: 'Link the quote to a company first' });
      const used = await tx.query<{ number: string }>(`SELECT number FROM sls_subscriptions WHERE quote_id = $1 AND status <> 'cancelled' LIMIT 1`, [quote.id]);
      if (used[0]) throw new ConflictError('SLS_QUOTE_CONVERTED', `This quote already started ${used[0].number}`);
      const lines = await tx.query<{ itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number }>(
        `SELECT (SELECT i.id FROM scm_items i WHERE i.workspace_id = $2 AND i.deleted_at IS NULL AND lower(i.sku) = lower(p.sku) LIMIT 1) AS "itemId",
                l.description, l.quantity::float AS quantity, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct"
           FROM crm_quote_lines l LEFT JOIN crm_products p ON p.id = l.product_id
          WHERE l.quote_id = $1 AND l.selected ORDER BY l.sort_order, l.created_at`,
        [quote.id, workspaceId],
      );
      if (!lines.length) throw new ValidationError({ quoteId: 'This quote has no lines' });
      const id = await this.insert(tx, scope, {
        companyId: quote.companyId,
        contactId: quote.contactId,
        name: quote.name,
        billingInterval: body.billingInterval,
        startDate: body.startDate,
        termMonths: body.termMonths,
        autoRenew: body.autoRenew,
        renewalUpliftPct: 0,
        ownerUserId: quote.ownerUserId,
        lines: lines.map((l) => ({ ...l, taxRate: quote.taxRate })),
        activate: false,
      }, { quoteId: quote.id, dealId: quote.dealId });
      if (body.activate) await this.activateIn(tx, scope, id);
      return this.load(tx, scope, id);
    });
  }

  private async insert(tx: SqlExecutor, scope: SupplyScope, body: z.infer<typeof subscriptionBody>, link: { quoteId?: string; dealId?: string | null }) {
    await this.parties(tx, scope.workspaceId, body.companyId, body.contactId ?? null);
    if (body.ownerUserId) await this.member(tx, scope.workspaceId, body.ownerUserId);
    const lines = await this.resolveLines(tx, scope.workspaceId, body.lines);
    const start = body.startDate ?? todayIso();
    const [terms] = await tx.query<{ days: number | null }>(`SELECT payment_terms_days AS days FROM sls_customer_terms WHERE company_id = $1`, [body.companyId]);
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'sls_subscription', { ...SLS_PREFIXES, ...scope.settings.prefixes });
    await tx.query(
      `INSERT INTO sls_subscriptions (id, organization_id, workspace_id, number, company_id, contact_id, quote_id, deal_id, name, status,
                                      billing_interval, start_date, anchor_date, term_months, term_end, auto_renew, renewal_uplift_pct,
                                      payment_terms_days, currency, mrr, notes, owner_user_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        id, scope.organizationId, scope.workspaceId, number, body.companyId, body.contactId ?? null, link.quoteId ?? null, link.dealId ?? null,
        body.name, body.billingInterval, start, body.termMonths ?? null, termEndOf(start, body.termMonths), body.autoRenew,
        body.renewalUpliftPct, body.paymentTermsDays ?? terms?.days ?? 30, scope.settings.baseCurrency.toUpperCase(),
        mrrOf(lines, body.billingInterval), body.notes ?? null, body.ownerUserId ?? scope.actor.userId, scope.actor.userId,
      ],
    );
    await this.writeLines(tx, scope.workspaceId, id, lines);
    await this.event(tx, scope, id, 'created', 0, 0, start);
    await slsAudit(tx, scope, 'sls_subscription', id, 'created', { quoteId: link.quoteId ?? null }, number);
    return id;
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof subscriptionPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (['cancelled', 'expired'].includes(sub.status)) throw new ConflictError('SLS_SUB_ENDED', `A ${sub.status} subscription cannot change`);
      const structural = body.companyId !== undefined || body.contactId !== undefined || body.billingInterval !== undefined
        || body.startDate !== undefined || body.termMonths !== undefined;
      if (structural && sub.status !== 'draft') {
        throw new ConflictError('SLS_SUB_LOCKED', 'Customer, interval, start and term are fixed once the subscription is live');
      }
      if (sub.status !== 'draft') this.access.require(scope, S.subscriptions, AccessLevel.UPDATE, 'Only subscription managers can change a live subscription');
      if (body.companyId !== undefined || body.contactId !== undefined) {
        await this.parties(tx, workspaceId, body.companyId ?? sub.companyId, body.contactId === undefined ? sub.contactId : body.contactId);
      }
      if (body.ownerUserId) await this.member(tx, workspaceId, body.ownerUserId);
      const p = new Params([id]);
      const sets: string[] = [];
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.companyId !== undefined) set('company_id', body.companyId);
      if (body.contactId !== undefined) set('contact_id', body.contactId);
      if (body.name !== undefined) set('name', body.name);
      if (body.autoRenew !== undefined) set('auto_renew', body.autoRenew);
      if (body.renewalUpliftPct !== undefined) set('renewal_uplift_pct', body.renewalUpliftPct);
      if (body.paymentTermsDays !== undefined) set('payment_terms_days', body.paymentTermsDays);
      if (body.ownerUserId !== undefined) set('owner_user_id', body.ownerUserId);
      if (body.notes !== undefined) set('notes', body.notes);
      const interval = body.billingInterval ?? sub.interval;
      const start = body.startDate ?? sub.startDate;
      const term = body.termMonths === undefined ? sub.termMonths : body.termMonths;
      if (structural) {
        set('billing_interval', interval);
        set('start_date', start);
        set('anchor_date', start);
        set('term_months', term);
        set('term_end', termEndOf(start, term));
        set('mrr', mrrOf(await this.lineRows(tx, id), interval));
      }
      if (body.autoRenew === true && sub.cancelAt) sets.push('cancel_at = NULL', 'cancel_reason = NULL');
      if (sets.length) await tx.query(`UPDATE sls_subscriptions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await slsAudit(tx, scope, 'sls_subscription', id, 'updated', { fields: Object.keys(body) }, sub.number);
      return this.load(tx, scope, id);
    });
  }

  /** Replaces the lines. On a live subscription this is an amendment: it shows as expansion or contraction and bills from the next invoice. */
  async amend(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof subscriptionLinesBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (['cancelled', 'expired'].includes(sub.status)) throw new ConflictError('SLS_SUB_ENDED', `A ${sub.status} subscription cannot change`);
      if (sub.status !== 'draft') this.access.require(scope, S.subscriptions, AccessLevel.UPDATE, 'Only subscription managers can amend a live subscription');
      const lines = await this.resolveLines(tx, workspaceId, body.lines);
      const mrr = mrrOf(lines, sub.interval);
      const proration = sub.status === 'active' && body.prorate ? await this.prorationFor(tx, sub, lines, body.effectiveDate) : null;
      if (proration && (proration.charge.total > 0 || proration.credit.total > 0)) {
        this.access.require(scope, S.invoices, AccessLevel.WRITE, 'You need access to raise Sales invoices to prorate a change');
      }
      await tx.query(`DELETE FROM sls_subscription_lines WHERE subscription_id = $1`, [id]);
      await this.writeLines(tx, workspaceId, id, lines);
      await tx.query(`UPDATE sls_subscriptions SET mrr = $2, updated_at = now() WHERE id = $1`, [id, mrr]);
      if (sub.status !== 'draft') {
        const live = sub.status === 'active';
        const settled = proration ? await this.settleProration(tx, scope, sub, proration, 'Plan change') : null;
        await this.event(tx, scope, id, 'amended', live ? sub.mrr : 0, live ? mrr : 0, proration?.from ?? todayIso(), body.note ?? null, {
          contractMrrBefore: sub.mrr, contractMrrAfter: mrr, ...(settled ? { proration: settled } : {}),
        });
        await slsAudit(tx, scope, 'sls_subscription', id, 'amended', { mrrBefore: sub.mrr, mrrAfter: mrr }, sub.number);
      }
      return this.load(tx, scope, id);
    });
  }

  /** What an amendment would charge or credit right now, without changing anything. */
  async amendPreview(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof subscriptionLinesBody>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id, false);
      const lines = await this.resolveLines(tx, workspaceId, body.lines);
      const mrr = mrrOf(lines, sub.interval);
      const proration = sub.status === 'active' && body.prorate ? await this.prorationFor(tx, sub, lines, body.effectiveDate) : null;
      return { mrrBefore: sub.mrr, mrrAfter: mrr, perCycle: totals(lines), currency: sub.currency, proration };
    });
  }

  /** The invoiced period that `on` falls in, when there is one to prorate against. */
  private async billedPeriod(tx: SqlExecutor, subscriptionId: string, on: string) {
    const [row] = await tx.query<{ invoiceId: string; periodStart: string; periodEnd: string }>(
      `SELECT si.invoice_id AS "invoiceId", si.period_start::text AS "periodStart", si.period_end::text AS "periodEnd"
         FROM sls_subscription_invoices si JOIN crm_invoices v ON v.id = si.invoice_id
        WHERE si.subscription_id = $1 AND si.kind = 'period' AND ${LIVE_INVOICE('v')} AND si.period_start <= $2 AND si.period_end >= $2
        ORDER BY si.period_start DESC LIMIT 1`,
      [subscriptionId, on],
    );
    return row ?? null;
  }

  private async prorationFor(tx: SqlExecutor, sub: Sub, after: readonly Line[], effectiveDate: string | undefined) {
    const from = effectiveDate ?? todayIso();
    if (from < addDaysIso(todayIso(), -31)) throw new ValidationError({ effectiveDate: 'A change can be backdated by at most 31 days' });
    if (from > addDaysIso(todayIso(), 366)) throw new ValidationError({ effectiveDate: 'That date is too far ahead' });
    const period = await this.billedPeriod(tx, sub.id, from);
    if (!period) return null;
    return prorationOf(await this.lineRows(tx, sub.id), after, period, from);
  }

  /** Raises the proration invoice and credit note and defers each over the days they cover. */
  private async settleProration(tx: SqlExecutor, scope: SupplyScope, sub: Sub, p: Proration, label: string) {
    const span = `${p.from} to ${p.to}, ${p.days}/${p.periodDays} days`;
    const out: { invoiceId?: string; invoiceNumber?: string; charged: number; creditNoteId?: string; creditNoteNumber?: string; credited: number; applied: number } = {
      charged: p.charge.total, credited: p.credit.total, applied: 0,
    };
    if (p.charges.length) {
      const issued = await this.raiseInvoice(tx, scope, sub, p.charges.map((c) => ({
        itemId: null, description: `${label} on ${sub.number} · ${span}${c.taxRate ? ` · tax ${c.taxRate}%` : ''}`,
        quantity: 1, unitPrice: c.net, discountPct: 0, taxRate: c.taxRate, net: c.net, tax: c.tax,
      })), `Proration for subscription ${sub.number} · ${span}`, p.from, p.to, 'proration');
      out.invoiceId = issued.id;
      out.invoiceNumber = issued.number;
    }
    if (p.credits.length) {
      const noteId = await issueCreditNote(tx, scope, {
        companyId: sub.companyId, invoiceId: p.period.invoiceId, reason: `${label} proration`,
        notes: `Unused time on subscription ${sub.number} · ${span}`,
        lines: p.credits.map((c) => ({
          itemId: null, description: `${label} credit on ${sub.number} · ${span}${c.taxRate ? ` · tax ${c.taxRate}%` : ''}`,
          quantity: 1, unitPrice: c.net, taxRate: c.taxRate, net: c.net, tax: c.tax,
        })),
      });
      const [note] = await tx.query<{ number: string }>(`UPDATE sls_credit_notes SET subscription_id = $2 WHERE id = $1 RETURNING number`, [noteId, sub.id]);
      out.creditNoteId = noteId;
      out.creditNoteNumber = note?.number;
      await createRevenueSchedule(tx, {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId, sourceKind: 'credit_note', creditNoteId: noteId,
        subscriptionId: sub.id, companyId: sub.companyId, description: `Credit note ${note?.number ?? ''} · ${sub.number}`,
        amount: -p.credit.net, currency: sub.currency, startDate: p.from, endDate: p.to, documentDate: todayIso(), userId: scope.actor.userId,
      });
      out.applied = await autoApplyCreditNote(tx, scope, noteId, [p.period.invoiceId]);
    }
    return out;
  }

  async activate(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.subscriptions, AccessLevel.WRITE, 'You cannot activate subscriptions');
      await this.activateIn(tx, scope, id);
      return this.load(tx, scope, id);
    });
  }

  private async activateIn(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const sub = await this.lock(tx, scope.workspaceId, id);
    if (sub.status !== 'draft') throw new ConflictError('SLS_SUB_STATE', `A ${sub.status} subscription cannot be activated`);
    if (sub.mrr <= 0) throw new ValidationError({ lines: 'A subscription needs at least one priced line' });
    await tx.query(
      `UPDATE sls_subscriptions SET status = 'active', activated_at = now(), anchor_date = start_date, cycle = 0, next_bill_date = start_date,
              term_end = $2, updated_at = now() WHERE id = $1`,
      [id, termEndOf(sub.startDate, sub.termMonths)],
    );
    await this.event(tx, scope, id, 'activated', 0, sub.mrr, sub.startDate);
    await slsAudit(tx, scope, 'sls_subscription', id, 'activated', { mrr: sub.mrr }, sub.number);
  }

  async pause(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (sub.status !== 'active') throw new ConflictError('SLS_SUB_STATE', 'Only an active subscription can be paused');
      await tx.query(`UPDATE sls_subscriptions SET status = 'paused', paused_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, scope, id, 'paused', sub.mrr, 0, todayIso());
      await slsAudit(tx, scope, 'sls_subscription', id, 'paused', {}, sub.number);
      return this.load(tx, scope, id);
    });
  }

  /** Billing picks up from the later of the resume date and the end of the period already billed. */
  async resume(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof resumeSubBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (sub.status !== 'paused') throw new ConflictError('SLS_SUB_STATE', 'Only a paused subscription can be resumed');
      const on = body.resumeOn ?? todayIso();
      const next = sub.nextBillDate && sub.nextBillDate > on ? sub.nextBillDate : on;
      await tx.query(
        `UPDATE sls_subscriptions SET status = 'active', paused_at = NULL, anchor_date = $2, cycle = 0, next_bill_date = $2, updated_at = now() WHERE id = $1`,
        [id, next],
      );
      await this.event(tx, scope, id, 'resumed', 0, sub.mrr, on, null, { nextBillDate: next });
      await slsAudit(tx, scope, 'sls_subscription', id, 'resumed', { nextBillDate: next }, sub.number);
      return this.load(tx, scope, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof cancelSubBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (!['active', 'paused'].includes(sub.status)) throw new ConflictError('SLS_SUB_STATE', `A ${sub.status} subscription cannot be cancelled`);
      if (body.when === 'period_end' && sub.status === 'active' && sub.nextBillDate && sub.nextBillDate > todayIso()) {
        await tx.query(
          `UPDATE sls_subscriptions SET cancel_at = next_bill_date, cancel_reason = $2, auto_renew = false, updated_at = now() WHERE id = $1`,
          [id, body.reason],
        );
        await this.event(tx, scope, id, 'cancel_scheduled', sub.mrr, sub.mrr, todayIso(), body.reason, { cancelAt: sub.nextBillDate });
      } else {
        let credit = null;
        if (body.creditUnused) {
          const from = addDaysIso(todayIso(), 1);
          const period = await this.billedPeriod(tx, id, from);
          if (period) {
            const p = prorationOf(await this.lineRows(tx, id), [], period, from);
            if (p.credits.length) {
              this.access.require(scope, S.invoices, AccessLevel.WRITE, 'You need access to Sales invoices to credit unused time');
              credit = await this.settleProration(tx, scope, sub, p, 'Cancellation');
            }
          }
        }
        await tx.query(`UPDATE sls_subscriptions SET cancel_reason = $2, cancel_at = current_date WHERE id = $1`, [id, body.reason]);
        await this.end(tx, scope, { ...sub, mrr: sub.status === 'active' ? sub.mrr : 0 }, 'cancelled', todayIso(), body.reason, credit ? { credit } : {});
      }
      await slsAudit(tx, scope, 'sls_subscription', id, 'cancel', { when: body.when, reason: body.reason }, sub.number);
      return this.load(tx, scope, id);
    });
  }

  /** Withdraws a cancellation that was waiting for the period end. */
  async keep(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (sub.status !== 'active' || !sub.cancelAt) throw new ConflictError('SLS_SUB_STATE', 'No cancellation is scheduled');
      await tx.query(`UPDATE sls_subscriptions SET cancel_at = NULL, cancel_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, scope, id, 'cancel_withdrawn', sub.mrr, sub.mrr, todayIso());
      return this.load(tx, scope, id);
    });
  }

  /** Renews the term now (ahead of time), applying the uplift to every price. */
  async renew(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof renewSubBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (sub.status !== 'active') throw new ConflictError('SLS_SUB_STATE', 'Only an active subscription can be renewed');
      if (!sub.termMonths || !sub.termEnd) throw new ConflictError('SLS_SUB_EVERGREEN', 'This subscription has no fixed term to renew');
      await this.renewIn(tx, scope, sub, body.upliftPct ?? sub.upliftPct, true);
      return this.load(tx, scope, id);
    });
  }

  private async renewIn(tx: SqlExecutor, scope: SupplyScope, sub: Sub, upliftPct: number, manual: boolean) {
    const termEnd = addDaysIso(addMonthsIso(addDaysIso(sub.termEnd as string, 1), sub.termMonths as number), -1);
    if (upliftPct !== 0) {
      await tx.query(`UPDATE sls_subscription_lines SET unit_price = round(unit_price * (1 + $2::numeric / 100), 4) WHERE subscription_id = $1`, [sub.id, upliftPct]);
    }
    const mrr = mrrOf(await this.lineRows(tx, sub.id), sub.interval);
    await tx.query(`UPDATE sls_subscriptions SET term_end = $2, mrr = $3, cancel_at = NULL, updated_at = now() WHERE id = $1`, [sub.id, termEnd, mrr]);
    await this.event(tx, scope, sub.id, 'renewed', sub.mrr, mrr, manual ? todayIso() : addDaysIso(sub.termEnd as string, 1), null, {
      upliftPct, termEnd, manual,
    });
    await slsAudit(tx, scope, 'sls_subscription', sub.id, 'renewed', { upliftPct, termEnd, manual }, sub.number);
  }

  private async end(
    tx: SqlExecutor, scope: SupplyScope, sub: Sub, status: 'cancelled' | 'expired', on: string, note: string | null = null, data: Record<string, unknown> = {},
  ) {
    await tx.query(
      `UPDATE sls_subscriptions SET status = $2, ended_at = now(), next_bill_date = NULL, paused_at = NULL, updated_at = now() WHERE id = $1`,
      [sub.id, status],
    );
    await this.event(tx, scope, sub.id, status, sub.mrr, 0, on, note, data);
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const sub = await this.lock(tx, workspaceId, id);
      if (sub.status !== 'draft') throw new ConflictError('SLS_SUB_STATE', 'Only a draft subscription can be deleted; cancel it instead');
      await tx.query(`DELETE FROM sls_subscriptions WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_subscription', id, 'deleted', {}, sub.number);
      return { id, deleted: true };
    });
  }

  // ---- billing

  async billingPreview(actor: Actor, workspaceId: string, query: z.infer<typeof billingPreviewQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const asOf = this.asOf(query.asOf);
      const ids = await tx.query<{ id: string }>(
        `SELECT id FROM sls_subscriptions WHERE workspace_id = $1 AND status = 'active' AND next_bill_date <= $2 ORDER BY next_bill_date, number`,
        [workspaceId, asOf],
      );
      const out = [];
      for (const { id } of ids) {
        const sub = await this.lock(tx, workspaceId, id, false);
        const periods = this.schedule(sub, MAX_CATCH_UP).filter((s) => s.periodStart <= asOf);
        const lines = await this.lineRows(tx, id);
        const perCycle = totals(lines);
        const [customer] = await tx.query<{ name: string }>(`SELECT name FROM crm_companies WHERE id = $1`, [sub.companyId]);
        out.push({
          id, number: sub.number, name: sub.name, customerName: customer?.name ?? null, nextBillDate: sub.nextBillDate,
          periods: periods.length, perCycle: perCycle.total, amount: money(perCycle.total * periods.length),
          stops: periods.length === 0 ? (sub.cancelAt ? 'cancels' : 'expires') : null,
        });
      }
      return { asOf, currency: scope.settings.baseCurrency.toUpperCase(), items: out, total: money(out.reduce((s, o) => s + o.amount, 0)) };
    });
  }

  /**
   * Raises every invoice that is due by `asOf`: each period billed in advance, catching up missed periods,
   * renewing or expiring terms and applying scheduled cancellations on the way.
   */
  async runBilling(actor: Actor, workspaceId: string, body: z.infer<typeof billingRunBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.subscriptions, AccessLevel.UPDATE, 'Only subscription managers can run billing');
      this.access.require(scope, S.invoices, AccessLevel.WRITE, 'You need access to raise Sales invoices');
      const asOf = this.asOf(body.asOf);
      const p = new Params([workspaceId, asOf]);
      const filter = body.subscriptionIds ? ` AND id = ANY(${p.add(body.subscriptionIds)}::uuid[])` : '';
      const due = await tx.query<{ id: string }>(
        `SELECT id FROM sls_subscriptions WHERE workspace_id = $1 AND status = 'active' AND next_bill_date <= $2${filter}
          ORDER BY next_bill_date, number`,
        p.values,
      );
      const result = { asOf, subscriptions: 0, invoices: [] as { id: string; number: string; subscription: string; total: number; periodStart: string }[], renewed: 0, expired: 0, cancelled: 0 };
      for (const { id } of due) {
        result.subscriptions++;
        for (let i = 0; i < MAX_CATCH_UP; i++) {
          const sub = await this.lock(tx, workspaceId, id);
          if (sub.status !== 'active' || !sub.nextBillDate || sub.nextBillDate > asOf) break;
          if (sub.cancelAt && sub.nextBillDate >= sub.cancelAt) {
            await this.end(tx, scope, sub, 'cancelled', sub.cancelAt, 'Scheduled cancellation');
            result.cancelled++;
            break;
          }
          if (sub.termEnd && sub.nextBillDate > sub.termEnd) {
            if (sub.autoRenew && sub.termMonths) {
              await this.renewIn(tx, scope, sub, sub.upliftPct, false);
              result.renewed++;
              continue;
            }
            await this.end(tx, scope, sub, 'expired', addDaysIso(sub.termEnd, 1), 'Term ended without renewal');
            result.expired++;
            break;
          }
          result.invoices.push(await this.bill(tx, scope, sub));
        }
      }
      await auditOf(tx, scope, 'sls_subscription', null, 'billing_run', {
        asOf, invoices: result.invoices.length, renewed: result.renewed, expired: result.expired, cancelled: result.cancelled,
      });
      return { ...result, total: money(result.invoices.reduce((s, v) => s + v.total, 0)) };
    });
  }

  private async bill(tx: SqlExecutor, scope: SupplyScope, sub: Sub) {
    const periodStart = sub.nextBillDate as string;
    const periodEnd = addDaysIso(addMonthsIso(sub.anchorDate, (sub.cycle + 1) * STEP[sub.interval]), -1);
    const lines = (await this.lineRows(tx, sub.id)).map((l) => ({
      ...l, ...priceLine(l), description: `${l.description} (${periodStart} to ${periodEnd})`.slice(0, 500),
    }));
    const issued = await this.raiseInvoice(tx, scope, sub, lines, `Subscription ${sub.number} · ${periodStart} to ${periodEnd}`, periodStart, periodEnd, 'period');
    await tx.query(
      `UPDATE sls_subscriptions SET cycle = cycle + 1, next_bill_date = $2, updated_at = now() WHERE id = $1`,
      [sub.id, addMonthsIso(sub.anchorDate, (sub.cycle + 1) * STEP[sub.interval])],
    );
    await this.event(tx, scope, sub.id, 'billed', sub.mrr, sub.mrr, periodStart, null, { invoiceId: issued.id, number: issued.number, total: issued.total, periodEnd });
    return { id: issued.id, number: issued.number, subscription: sub.number, total: issued.total, periodStart };
  }

  /**
   * Issues a Sales invoice for a subscription service period and defers its net revenue over that period,
   * so Finance recognizes it as the service is delivered rather than on the invoice date.
   */
  private async raiseInvoice(
    tx: SqlExecutor, scope: SupplyScope, sub: Sub, lines: readonly (Line & { net: number; tax: number })[], notes: string,
    periodStart: string, periodEnd: string, kind: 'period' | 'proration',
  ) {
    const subtotal = money(lines.reduce((s, l) => s + l.net, 0));
    const tax = money(lines.reduce((s, l) => s + l.tax, 0));
    const total = money(subtotal + tax);
    const today = todayIso();
    const issuedOn = periodStart < today ? periodStart : today;
    const invoiceId = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'sls_invoice', { ...SLS_PREFIXES, ...scope.settings.prefixes });
    await tx.query(
      `INSERT INTO crm_invoices (id, workspace_id, company_id, contact_id, deal_id, invoice_number, amount, subtotal, tax_total, currency, status,
                                 due_on, notes, owner_user_id, issued_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'sent',$11,$12,$13,$14)`,
      [
        invoiceId, scope.workspaceId, sub.companyId, sub.contactId, sub.dealId, number, total, subtotal, tax, sub.currency,
        addDaysIso(issuedOn, sub.paymentTermsDays), notes, sub.ownerUserId, issuedOn,
      ],
    );
    for (const [i, l] of lines.entries()) {
      await tx.query(
        `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [randomUUID(), invoiceId, scope.workspaceId, i + 1, l.itemId, l.description.slice(0, 500), l.quantity, l.unitPrice, l.discountPct, l.taxRate, l.net, l.tax],
      );
    }
    await tx.query(
      `INSERT INTO sls_subscription_invoices (id, workspace_id, subscription_id, invoice_id, period_start, period_end, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), scope.workspaceId, sub.id, invoiceId, periodStart, periodEnd, kind],
    );
    if (subtotal > 0) {
      await createRevenueSchedule(tx, {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId, sourceKind: 'invoice', invoiceId, subscriptionId: sub.id,
        companyId: sub.companyId, description: `Invoice ${number} · ${sub.number} ${sub.name}`, amount: subtotal, currency: sub.currency,
        startDate: periodStart, endDate: periodEnd, documentDate: issuedOn, userId: scope.actor.userId,
      });
    }
    const taxed = await applyInvoiceTax(tx, scope.workspaceId, invoiceId, { reprice: true, issue: true, currency: sub.currency });
    await slsAudit(tx, scope, 'sls_invoice', invoiceId, 'issued', { subscriptionId: sub.id, total: taxed.amount, periodStart, periodEnd, kind }, number);
    return { id: invoiceId, number, total: taxed.amount };
  }

  private asOf(value: string | undefined) {
    const today = todayIso();
    const asOf = value ?? today;
    if (asOf > addDaysIso(today, 60)) throw new ValidationError({ asOf: 'Billing can run at most 60 days ahead' });
    return asOf;
  }

  // ---- helpers

  private async parties(tx: SqlExecutor, workspaceId: string, companyId: string, contactId: string | null) {
    const rows = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [companyId, workspaceId]);
    if (!rows[0]) throw new ValidationError({ companyId: 'Unknown customer' });
    if (contactId) {
      const c = await tx.query(`SELECT 1 FROM crm_contacts WHERE id = $1 AND workspace_id = $2 AND company_id = $3 AND deleted_at IS NULL`, [contactId, workspaceId, companyId]);
      if (!c[0]) throw new ValidationError({ contactId: 'That contact does not belong to this customer' });
    }
  }

  private async member(tx: SqlExecutor, workspaceId: string, userId: string) {
    const rows = await tx.query(`SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, userId]);
    if (!rows[0]) throw new ValidationError({ ownerUserId: 'The owner must be a member of this workspace' });
  }

  private async resolveLines(tx: SqlExecutor, workspaceId: string, input: readonly LineInput[]): Promise<Line[]> {
    const ids = [...new Set(input.map((l) => l.itemId).filter((x): x is string => !!x))];
    const items = ids.length
      ? await tx.query<{ id: string; name: string; sku: string; itemType: string; taxRate: number }>(
        `SELECT id, name, sku, item_type AS "itemType", tax_rate::float AS "taxRate" FROM scm_items
          WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, ids],
      )
      : [];
    const byId = new Map(items.map((i) => [i.id, i]));
    return input.map((l, i) => {
      const item = l.itemId ? byId.get(l.itemId) : undefined;
      if (l.itemId && !item) throw new ValidationError({ [`lines.${i}.itemId`]: 'Unknown item' });
      if (item?.itemType === 'asset') throw new ValidationError({ [`lines.${i}.itemId`]: `${item.sku} is a fixed asset` });
      const description = l.description?.trim() || item?.name;
      if (!description) throw new ValidationError({ [`lines.${i}.description`]: 'Pick an item or describe the charge' });
      return { itemId: item?.id ?? null, description, quantity: l.quantity, unitPrice: l.unitPrice, discountPct: l.discountPct, taxRate: l.taxRate ?? item?.taxRate ?? 0 };
    });
  }

  private async writeLines(tx: SqlExecutor, workspaceId: string, id: string, lines: readonly Line[]) {
    for (const [i, l] of lines.entries()) {
      await tx.query(
        `INSERT INTO sls_subscription_lines (id, subscription_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [randomUUID(), id, workspaceId, i + 1, l.itemId, l.description, l.quantity, l.unitPrice, l.discountPct, l.taxRate],
      );
    }
  }

  private lineRows(tx: SqlExecutor, id: string) {
    return tx.query<Line & { id: string; sku: string | null }>(
      `SELECT l.id, l.item_id AS "itemId", i.sku, l.description, l.quantity::float AS quantity, l.unit_price::float AS "unitPrice",
              l.discount_pct::float AS "discountPct", l.tax_rate::float AS "taxRate"
         FROM sls_subscription_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.subscription_id = $1 ORDER BY l.line_no`,
      [id],
    );
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string, forUpdate = true): Promise<Sub> {
    const rows = await tx.query<Sub>(
      `SELECT id, number, status, company_id AS "companyId", contact_id AS "contactId", deal_id AS "dealId", name, billing_interval AS interval,
              start_date::text AS "startDate", anchor_date::text AS "anchorDate", cycle, next_bill_date::text AS "nextBillDate",
              term_months AS "termMonths", term_end::text AS "termEnd", auto_renew AS "autoRenew", renewal_uplift_pct::float AS "upliftPct",
              payment_terms_days AS "paymentTermsDays", currency, mrr::float AS mrr, cancel_at::text AS "cancelAt", owner_user_id AS "ownerUserId"
         FROM sls_subscriptions WHERE id = $1 AND workspace_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Subscription', id);
    return rows[0];
  }

  private async event(
    tx: SqlExecutor, scope: SupplyScope, id: string, kind: string, before: number, after: number, on: string,
    note: string | null = null, data: Record<string, unknown> = {},
  ) {
    await tx.query(
      `INSERT INTO sls_subscription_events (id, workspace_id, subscription_id, kind, mrr_before, mrr_after, effective_on, note, data, actor_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [randomUUID(), scope.workspaceId, id, kind, before, after, on, note, JSON.stringify(data), scope.actor.userId],
    );
  }
}
