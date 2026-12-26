import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { Params, SUPPLY_SLUGS } from '../common.js';
import type { SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CHANNELS = ['contract', 'sourced', 'requisition', 'unmanaged'] as const;
export type SpendChannel = (typeof CHANNELS)[number];

const filters = {
  from: isoDate.optional(),
  to: isoDate.optional(),
  vendorId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
};

export const spendQuery = z
  .object({
    ...filters,
    /** Share of spend that defines the "core" vendor base; vendors beyond it are tail spend. */
    corePct: z.coerce.number().min(50).max(99).default(80),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'From must be on or before To', path: ['to'] });

export const spendLinesQuery = z
  .object({
    ...filters,
    itemId: z.string().uuid().optional(),
    channel: z.enum(CHANNELS).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(5000).default(25),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'From must be on or before To', path: ['to'] });

type Filters = { from?: string; to?: string; vendorId?: string; categoryId?: string; departmentId?: string };

/** Orders that commit spend: anything approved onward that wasn't rejected or cancelled. */
const COMMITTED = `po.status NOT IN ('draft','pending_approval','rejected','cancelled')`;
const LIVE_CONTRACT = `('active','expired','renewed','terminated')`;

const round = (v: number | null | undefined, dp = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);
const share = (part: number, whole: number) => (whole > 0 ? round((100 * part) / whole, 1) : null);
const day = (d: Date) => d.toISOString().slice(0, 10);

function window(q: Filters): { from: string; to: string; priorFrom: string; priorTo: string } {
  const to = q.to ?? day(new Date());
  const from = q.from ?? day(new Date(Date.parse(`${to}T00:00:00Z`) - 364 * 86_400_000));
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  const priorTo = day(new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000));
  const priorFrom = day(new Date(Date.parse(`${priorTo}T00:00:00Z`) - (span - 1) * 86_400_000));
  return { from, to, priorFrom, priorTo };
}

/**
 * Committed spend at PO-line grain in the workspace base currency, classified by buying channel:
 * under a contract or blanket agreement, competitively sourced (RFQ / quotation), raised from a requisition,
 * or unmanaged (straight to PO with none of the above — maverick spend).
 */
function spendCte(p: Params, q: Filters & { itemId?: string }, from: string, to: string): string {
  const where = [
    `po.workspace_id = $1`, `po.deleted_at IS NULL`, COMMITTED, `l.status <> 'cancelled'`,
    `po.order_date >= ${p.add(from)}::date`, `po.order_date <= ${p.add(to)}::date`,
  ];
  if (q.vendorId) where.push(`po.vendor_id = ${p.add(q.vendorId)}`);
  if (q.categoryId) {
    const c = p.add(q.categoryId);
    where.push(`(i.category_id = ${c} OR i.subcategory_id = ${c})`);
  }
  if (q.departmentId) where.push(`coalesce(po.department_id, rq.department_id) = ${p.add(q.departmentId)}`);
  if (q.itemId) where.push(`l.item_id = ${p.add(q.itemId)}`);
  return `
    spend AS (
      SELECT l.id AS line_id, po.id AS po_id, po.number AS po_number, po.order_date, po.vendor_id, v.name AS vendor,
             coalesce(po.department_id, rq.department_id) AS department_id, i.category_id, l.item_id,
             coalesce(i.name, l.description) AS item, i.sku, l.description,
             (l.quantity * coalesce(nullif(l.conversion_factor, 0), 1)) AS base_qty,
             (l.line_total * po.exchange_rate) AS amount,
             CASE WHEN l.quantity > 0
                  THEN l.unit_price * (1 - coalesce(l.discount_pct, 0) / 100) * po.exchange_rate / coalesce(nullif(l.conversion_factor, 0), 1) END AS unit_base,
             CASE WHEN EXISTS (SELECT 1 FROM scm_agreement_releases ar WHERE ar.po_id = po.id)
                    OR EXISTS (SELECT 1 FROM scm_contracts ct WHERE ct.workspace_id = po.workspace_id AND ct.vendor_id = po.vendor_id AND ct.deleted_at IS NULL
                                  AND ct.status IN ${LIVE_CONTRACT} AND ct.start_date <= po.order_date
                                  AND coalesce(ct.terminated_at::date, ct.end_date, 'infinity'::date) >= po.order_date) THEN 'contract'
                  WHEN po.rfq_id IS NOT NULL OR po.quotation_id IS NOT NULL THEN 'sourced'
                  WHEN po.requisition_id IS NOT NULL THEN 'requisition'
                  ELSE 'unmanaged' END AS channel,
             coalesce(rq.is_emergency, false) AS emergency
        FROM scm_po_lines l
        JOIN scm_purchase_orders po ON po.id = l.po_id
        JOIN scm_vendors v ON v.id = po.vendor_id
        LEFT JOIN scm_requisitions rq ON rq.id = po.requisition_id
        LEFT JOIN scm_items i ON i.id = l.item_id
       WHERE ${where.join(' AND ')}
    )`;
}

/** Approved vendor invoices converted to base currency (own currency, the PO's rate, then the finance rate table). */
function invoiceCte(p: Params, scope: SupplyScope, q: Filters, from: string, to: string): string {
  const base = p.add(scope.settings.baseCurrency);
  const where = [
    `i.workspace_id = $1`, `i.status IN ('approved','partially_paid','paid')`,
    `i.invoice_date >= ${p.add(from)}::date`, `i.invoice_date <= ${p.add(to)}::date`,
  ];
  if (q.vendorId) where.push(`i.vendor_id = ${p.add(q.vendorId)}`);
  if (q.departmentId) where.push(`coalesce(po.department_id, rq.department_id) = ${p.add(q.departmentId)}`);
  return `
    inv AS (
      SELECT i.id, i.vendor_id, i.po_id, i.invoice_date, x.rate,
             (CASE WHEN i.kind = 'credit_note' THEN -i.total ELSE i.total END) * x.rate AS amount, i.amount_paid * x.rate AS paid
        FROM scm_vendor_invoices i
        LEFT JOIN scm_purchase_orders po ON po.id = i.po_id
        LEFT JOIN scm_requisitions rq ON rq.id = po.requisition_id
        CROSS JOIN LATERAL (
          SELECT CASE WHEN i.currency = ${base} THEN 1
                      WHEN po.currency = i.currency THEN po.exchange_rate
                      ELSE (SELECT r.rate FROM fin_exchange_rates r
                             WHERE r.organization_id = i.organization_id AND r.from_currency = i.currency AND r.to_currency = ${base} AND r.rate_date <= i.invoice_date
                             ORDER BY r.rate_date DESC LIMIT 1) END AS rate
        ) x
       WHERE ${where.join(' AND ')}
    )`;
}

export class SpendAnalyticsService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.spendAnalytics);
    if (!this.ctx.access.canSeeCost(scope)) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Spend analytics needs permission to see costs');
    return scope;
  }

  analyse(actor: Actor, workspaceId: string, q: z.infer<typeof spendQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const w = window(q);
      const p = new Params([workspaceId]);
      const cte = spendCte(p, q, w.from, w.to);
      const run = <T extends Record<string, unknown>>(body: string) => tx.query<T>(`WITH ${cte} ${body}`, p.values);

      const [head] = await run<{ total: number; lines: number; orders: number; vendors: number; items: number; emergency: number }>(
        `SELECT coalesce(sum(amount), 0)::float AS total, count(*)::int AS lines, count(DISTINCT po_id)::int AS orders,
                count(DISTINCT vendor_id)::int AS vendors, count(DISTINCT coalesce(item_id::text, lower(description)))::int AS items,
                coalesce(sum(amount) FILTER (WHERE emergency), 0)::float AS emergency
           FROM spend`,
      );
      const total = head?.total ?? 0;

      const pp = new Params([workspaceId]);
      const [prior] = await tx.query<{ total: number }>(`WITH ${spendCte(pp, q, w.priorFrom, w.priorTo)} SELECT coalesce(sum(amount), 0)::float AS total FROM spend`, pp.values);
      const priorTotal = prior?.total ?? 0;

      const charges = q.categoryId
        ? null
        : ((await run<{ charges: number }>(
          `SELECT coalesce(sum((po.total - x.lines) * po.exchange_rate), 0)::float AS charges
             FROM (SELECT DISTINCT po_id FROM spend) s JOIN scm_purchase_orders po ON po.id = s.po_id
             CROSS JOIN LATERAL (SELECT coalesce(sum(line_total), 0) AS lines FROM scm_po_lines WHERE po_id = po.id AND status <> 'cancelled') x`,
        ))[0]?.charges ?? 0);

      const channelRows = await run<{ channel: SpendChannel; amount: number; orders: number; lines: number }>(
        `SELECT channel, sum(amount)::float AS amount, count(DISTINCT po_id)::int AS orders, count(*)::int AS lines FROM spend GROUP BY channel`,
      );
      const channels = CHANNELS.map((channel) => {
        const r = channelRows.find((c) => c.channel === channel);
        return { channel, amount: round(r?.amount ?? 0) ?? 0, orders: r?.orders ?? 0, lines: r?.lines ?? 0, share: share(r?.amount ?? 0, total) };
      });
      const managed = channels.filter((c) => c.channel === 'contract' || c.channel === 'sourced').reduce((s, c) => s + c.amount, 0);

      const vendorRows = await run<{ id: string; name: string; amount: number; orders: number; contract: number; unmanaged: number }>(
        `SELECT vendor_id AS id, vendor AS name, sum(amount)::float AS amount, count(DISTINCT po_id)::int AS orders,
                coalesce(sum(amount) FILTER (WHERE channel = 'contract'), 0)::float AS contract,
                coalesce(sum(amount) FILTER (WHERE channel = 'unmanaged'), 0)::float AS unmanaged
           FROM spend GROUP BY vendor_id, vendor ORDER BY amount DESC, vendor`,
      );
      let running = 0;
      let coreVendors = 0;
      const ranked = vendorRows.map((v) => {
        const before = running;
        running += v.amount;
        const core = total > 0 && (100 * before) / total < q.corePct;
        if (core) coreVendors += 1;
        return { ...v, amount: round(v.amount) ?? 0, contract: round(v.contract) ?? 0, unmanaged: round(v.unmanaged) ?? 0, share: share(v.amount, total), cumulativeShare: share(running, total), tail: !core };
      });
      const tail = ranked.filter((v) => v.tail);
      const hhi = total > 0 ? Math.round(vendorRows.reduce((s, v) => s + ((100 * v.amount) / total) ** 2, 0)) : null;

      const group = (key: string, table: string, label: string) =>
        run<{ id: string | null; name: string; amount: number; orders: number; vendors: number }>(
          `SELECT s.${key} AS id, coalesce(t.name, '${label}') AS name, sum(s.amount)::float AS amount,
                  count(DISTINCT s.po_id)::int AS orders, count(DISTINCT s.vendor_id)::int AS vendors
             FROM spend s LEFT JOIN ${table} t ON t.id = s.${key}
            GROUP BY s.${key}, t.name ORDER BY amount DESC LIMIT 25`,
        );
      const withShare = <T extends { amount: number }>(rows: T[]) => rows.map((r) => ({ ...r, amount: round(r.amount) ?? 0, share: share(r.amount, total) }));
      const byCategory = withShare(await group('category_id', 'scm_categories', 'Uncategorised'));
      const byDepartment = withShare(await group('department_id', 'cfg_options', 'No department'));

      const trendRows = await run<{ month: string; contract: number; sourced: number; requisition: number; unmanaged: number; total: number }>(
        `SELECT to_char(m, 'YYYY-MM') AS month,
                coalesce(sum(s.amount) FILTER (WHERE s.channel = 'contract'), 0)::float AS contract,
                coalesce(sum(s.amount) FILTER (WHERE s.channel = 'sourced'), 0)::float AS sourced,
                coalesce(sum(s.amount) FILTER (WHERE s.channel = 'requisition'), 0)::float AS requisition,
                coalesce(sum(s.amount) FILTER (WHERE s.channel = 'unmanaged'), 0)::float AS unmanaged,
                coalesce(sum(s.amount), 0)::float AS total
           FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month') m
           LEFT JOIN spend s ON date_trunc('month', s.order_date) = m
          GROUP BY m ORDER BY m`,
      );

      const ip = new Params([workspaceId]);
      const invRows = q.categoryId
        ? null
        : await tx.query<{ month: string | null; invoiced: number; paid: number; offPo: number; offPoCount: number; unconverted: number }>(
          `WITH ${invoiceCte(ip, scope, q, w.from, w.to)}
           SELECT to_char(date_trunc('month', invoice_date), 'YYYY-MM') AS month,
                  coalesce(sum(amount), 0)::float AS invoiced, coalesce(sum(paid), 0)::float AS paid,
                  coalesce(sum(amount) FILTER (WHERE po_id IS NULL), 0)::float AS "offPo",
                  count(*) FILTER (WHERE po_id IS NULL)::int AS "offPoCount", count(*) FILTER (WHERE rate IS NULL)::int AS unconverted
             FROM inv GROUP BY ROLLUP (to_char(date_trunc('month', invoice_date), 'YYYY-MM')) ORDER BY 1 NULLS LAST`,
          ip.values,
        );
      const invTotal = invRows?.find((r) => r.month === null);
      const invByMonth = new Map((invRows ?? []).filter((r) => r.month).map((r) => [r.month, r]));
      const trend = trendRows.map((t) => ({
        ...t,
        invoiced: invRows ? (round(invByMonth.get(t.month)?.invoiced ?? 0) ?? 0) : null,
        offPo: invRows ? (round(invByMonth.get(t.month)?.offPo ?? 0) ?? 0) : null,
      }));

      // Price harmonisation: what the same item would have cost at the best net unit price paid in the period.
      const priceRows = await run<{
        itemId: string; item: string; sku: string | null; purchases: number; vendors: number; qty: number; amount: number;
        minUnit: number; avgUnit: number; maxUnit: number; firstUnit: number; lastUnit: number; opportunity: number; bestVendor: string | null;
      }>(
        `, priced AS (
           SELECT s.*, min(unit_base) OVER (PARTITION BY item_id) AS best,
                  first_value(unit_base) OVER (PARTITION BY item_id ORDER BY order_date, line_id) AS first_unit,
                  first_value(unit_base) OVER (PARTITION BY item_id ORDER BY order_date DESC, line_id DESC) AS last_unit,
                  first_value(vendor) OVER (PARTITION BY item_id ORDER BY unit_base, order_date DESC) AS best_vendor
             FROM spend s WHERE item_id IS NOT NULL AND unit_base IS NOT NULL AND base_qty > 0)
         SELECT item_id AS "itemId", min(item) AS item, min(sku) AS sku, count(*)::int AS purchases, count(DISTINCT vendor_id)::int AS vendors,
                sum(base_qty)::float AS qty, sum(base_qty * unit_base)::float AS amount,
                min(unit_base)::float AS "minUnit", (sum(base_qty * unit_base) / nullif(sum(base_qty), 0))::float AS "avgUnit", max(unit_base)::float AS "maxUnit",
                min(first_unit)::float AS "firstUnit", min(last_unit)::float AS "lastUnit",
                sum(base_qty * (unit_base - best))::float AS opportunity, min(best_vendor) AS "bestVendor"
           FROM priced GROUP BY item_id HAVING count(*) >= 2
          ORDER BY opportunity DESC, amount DESC LIMIT 20`,
      );
      const priceOpportunities = priceRows.map((r) => ({
        ...r,
        qty: round(r.qty, 3) ?? 0, amount: round(r.amount) ?? 0, minUnit: round(r.minUnit, 4) ?? 0, avgUnit: round(r.avgUnit, 4) ?? 0, maxUnit: round(r.maxUnit, 4) ?? 0,
        firstUnit: round(r.firstUnit, 4) ?? 0, lastUnit: round(r.lastUnit, 4) ?? 0, opportunity: round(r.opportunity) ?? 0,
        changePct: r.firstUnit > 0 ? round((100 * (r.lastUnit - r.firstUnit)) / r.firstUnit, 1) : null,
      }));

      // Competitive sourcing: awarded quotation against the average bid on the same RFQ (two or more bids, same currency).
      const [sourcing] = await run<{ events: number; awarded: number; avgBid: number }>(
        `, awarded AS (
           SELECT DISTINCT ON (po.rfq_id) po.rfq_id, po.quotation_id, po.exchange_rate, q.total AS awarded_total, q.currency
             FROM (SELECT DISTINCT po_id FROM spend) s JOIN scm_purchase_orders po ON po.id = s.po_id
             JOIN scm_quotations q ON q.id = po.quotation_id
            WHERE po.rfq_id IS NOT NULL ORDER BY po.rfq_id, po.order_date)
         SELECT count(*)::int AS events, coalesce(sum(a.awarded_total * a.exchange_rate), 0)::float AS awarded,
                coalesce(sum(b.avg_total * a.exchange_rate), 0)::float AS "avgBid"
           FROM awarded a
           JOIN LATERAL (SELECT avg(q.total) AS avg_total, count(*) AS bids FROM scm_quotations q
                          WHERE q.rfq_id = a.rfq_id AND q.currency = a.currency AND q.status NOT IN ('withdrawn')) b ON b.bids >= 2`,
      );
      const savings = sourcing ? sourcing.avgBid - sourcing.awarded : 0;

      return {
        currency: scope.settings.baseCurrency,
        period: { from: w.from, to: w.to, priorFrom: w.priorFrom, priorTo: w.priorTo },
        summary: {
          total: round(total) ?? 0,
          priorTotal: round(priorTotal) ?? 0,
          changePct: priorTotal > 0 ? round((100 * (total - priorTotal)) / priorTotal, 1) : null,
          orders: head?.orders ?? 0,
          lines: head?.lines ?? 0,
          vendors: head?.vendors ?? 0,
          items: head?.items ?? 0,
          avgOrderValue: head?.orders ? round(total / head.orders) : null,
          headerCharges: round(charges),
          emergency: round(head?.emergency ?? 0) ?? 0,
          underManagementPct: share(managed, total),
          unmanaged: channels.find((c) => c.channel === 'unmanaged')?.amount ?? 0,
          invoiced: invTotal ? round(invTotal.invoiced) : invRows ? 0 : null,
          paid: invTotal ? round(invTotal.paid) : invRows ? 0 : null,
          offPoInvoiced: invTotal ? round(invTotal.offPo) : invRows ? 0 : null,
          offPoInvoices: invTotal?.offPoCount ?? (invRows ? 0 : null),
          unconvertedInvoices: invTotal?.unconverted ?? 0,
        },
        channels,
        concentration: {
          corePct: q.corePct,
          coreVendors,
          tailVendors: tail.length,
          tailSpend: round(tail.reduce((s, v) => s + v.amount, 0)) ?? 0,
          tailShare: share(tail.reduce((s, v) => s + v.amount, 0), total),
          top5Share: share(vendorRows.slice(0, 5).reduce((s, v) => s + v.amount, 0), total),
          hhi,
        },
        byVendor: ranked.slice(0, 50),
        byCategory,
        byDepartment,
        trend,
        priceOpportunities,
        sourcing: {
          events: sourcing?.events ?? 0,
          awarded: round(sourcing?.awarded ?? 0) ?? 0,
          averageBid: round(sourcing?.avgBid ?? 0) ?? 0,
          savings: round(savings) ?? 0,
          savingsPct: sourcing && sourcing.avgBid > 0 ? round((100 * savings) / sourcing.avgBid, 1) : null,
        },
      };
    });
  }

  /** Drill-through to the PO lines behind any figure on the dashboard. */
  lines(actor: Actor, workspaceId: string, q: z.infer<typeof spendLinesQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const w = window(q);
      const p = new Params([workspaceId]);
      const cte = spendCte(p, q, w.from, w.to);
      const channel = q.channel ? ` WHERE s.channel = ${p.add(q.channel)}` : '';
      const [count] = await tx.query<{ n: number; amount: number }>(
        `WITH ${cte} SELECT count(*)::int AS n, coalesce(sum(amount), 0)::float AS amount FROM spend s${channel}`,
        p.values,
      );
      const limit = p.add(q.pageSize);
      const offset = p.add((q.page - 1) * q.pageSize);
      const rows = await tx.query(
        `WITH ${cte}
         SELECT s.line_id AS id, s.po_id AS "poId", s.po_number AS "poNumber", s.order_date::text AS "orderDate", s.vendor_id AS "vendorId", s.vendor,
                s.item_id AS "itemId", s.item, s.sku, c.name AS category, d.name AS department, s.channel, s.emergency,
                s.base_qty::float AS quantity, s.unit_base::float AS "unitPrice", s.amount::float AS amount
           FROM spend s LEFT JOIN scm_categories c ON c.id = s.category_id LEFT JOIN cfg_options d ON d.id = s.department_id
           ${channel}
          ORDER BY s.order_date DESC, s.po_number DESC, s.line_id
          LIMIT ${limit} OFFSET ${offset}`,
        p.values,
      );
      return { period: { from: w.from, to: w.to }, total: count?.n ?? 0, amount: round(count?.amount ?? 0) ?? 0, page: q.page, pageSize: q.pageSize, rows };
    });
  }
}
