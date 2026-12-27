import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { SupplyScope } from '../supply/access.js';
import { money, qty } from '../supply/common.js';
import { auditOf } from '../supply/context.js';

export const SLS_SLUGS = {
  dashboard: 'sales.dashboard',
  orders: 'sales.orders',
  deliveries: 'sales.deliveries',
  invoices: 'sales.invoices',
  payments: 'sales.payments',
  customers: 'sales.customers',
  pricing: 'sales.pricing',
  returns: 'sales.returns',
  creditNotes: 'sales.credit-notes',
  subscriptions: 'sales.subscriptions',
  commissions: 'sales.commissions',
  command: 'sales.command',
  analytics: 'sales.analytics',
  contracts: 'sales.contracts',
  promotions: 'sales.promotions',
  collections: 'sales.collections',
  approvals: 'sales.approvals',
  shipping: 'sales.shipping',
  promise: 'sales.promise',
  territories: 'sales.territories',
  schedules: 'sales.schedules',
  standing: 'sales.standing',
  portal: 'sales.portal',
  shipTos: 'sales.ship-tos',
  customerItems: 'sales.customer-items',
  kits: 'sales.kits',
  surcharges: 'sales.surcharges',
  rebates: 'sales.rebates',
  statements: 'sales.statements',
  leakage: 'sales.leakage',
} as const;

export const SLS_PREFIXES: Record<string, string> = {
  sls_order: 'SO', sls_delivery: 'DN', sls_invoice: 'INV', sls_payment: 'RCT', sls_return: 'RMA', sls_credit_note: 'CN', sls_subscription: 'SUB',
};

/** `scm_stock_ledger.source_type` for goods a customer sent back. */
export const RETURN_SOURCE = 'sls_return';
/** Quantity of an order line already on returns that still count (not cancelled). */
export const RETURNED_SQL = (line: string) => `coalesce((SELECT sum(rl.quantity) FROM sls_return_lines rl JOIN sls_returns rr ON rr.id = rl.return_id
  WHERE rl.order_line_id = ${line}.id AND rr.status <> 'cancelled'), 0)`;
export const RETURN_REASONS = ['damaged', 'defective', 'wrong_item', 'not_needed', 'late', 'other'] as const;

/**
 * What a customer owes or has committed to: open invoices, plus confirmed order value not yet invoiced,
 * less unapplied credit notes. This is what the credit limit is checked against.
 */
export const EXPOSURE_SQL = (company: string) => `(
  coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v
             WHERE v.company_id = ${company} AND v.status = 'sent' AND v.deleted_at IS NULL), 0)
  + coalesce((SELECT sum(CASE WHEN l.quantity > 0 THEN greatest(
               (CASE WHEN o.closed_short THEN l.delivered_qty ELSE l.quantity END)
               - coalesce((SELECT sum(il.quantity) FROM sls_invoice_lines il JOIN crm_invoices iv ON iv.id = il.invoice_id
                            WHERE il.order_line_id = l.id AND iv.status <> 'void' AND iv.deleted_at IS NULL), 0), 0)
               * (l.net_amount + l.tax_amount) / l.quantity ELSE 0 END)
               FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
              WHERE o.company_id = ${company} AND o.status = 'confirmed'), 0)
  - coalesce((SELECT sum(n.total - n.amount_applied) FROM sls_credit_notes n
               WHERE n.company_id = ${company} AND n.status = 'issued'), 0)
)`;

/** `scm_reservations.source_type` for stock held against a sales order line (`source_id` = line id). */
export const RESERVATION_SOURCE = 'sales_order';
/** `scm_stock_ledger.source_type` for goods issued on a delivery note. */
export const DELIVERY_SOURCE = 'sls_delivery';

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Bins stock can be promised and picked from: pickable, not receiving or quarantine, batch not expired. */
export const PICKABLE_SQL = (balance: string) => `NOT EXISTS (SELECT 1 FROM scm_locations pl WHERE pl.id = ${balance}.location_id
    AND (NOT pl.is_pickable OR pl.kind IN ('quarantine','receiving')))
  AND NOT EXISTS (SELECT 1 FROM scm_batches pb WHERE pb.id = ${balance}.batch_id AND pb.expiry_date < CURRENT_DATE)`;

/** Unreserved stock of an item that can ship from a warehouse (all warehouses when the warehouse is NULL). */
export const AVAILABLE_SQL = (item: string, warehouse: string) => `coalesce((SELECT sum(ab.on_hand - ab.reserved) FROM scm_stock_balances ab
  WHERE ab.item_id = ${item} AND (${warehouse}::uuid IS NULL OR ab.warehouse_id = ${warehouse}) AND ab.variant_id IS NULL
    AND ${PICKABLE_SQL('ab')}), 0)`;

export const PAYMENT_METHODS = ['bank_transfer', 'upi', 'card', 'cash', 'cheque', 'other'] as const;

export function slsAudit(
  tx: SqlExecutor,
  scope: SupplyScope,
  entity:
    | 'sls_order' | 'sls_delivery' | 'sls_invoice' | 'sls_payment' | 'sls_customer' | 'sls_price_list' | 'sls_return' | 'sls_credit_note'
    | 'sls_subscription' | 'sls_commission_plan' | 'sls_commission_statement' | 'sls_wave'
    | 'sls_contract' | 'sls_promotion' | 'sls_collection' | 'sls_standing',
  entityId: string,
  action: string,
  data: Record<string, unknown> = {},
  ref: string | null = null,
) {
  return auditOf(tx, scope, entity, entityId, action, data, ref);
}

export type PricedLine = { quantity: number; unitPrice: number; discountPct: number; taxRate: number };

/** Net (after discount) and tax for one line, rounded to cents. */
export function priceLine(line: PricedLine): { gross: number; net: number; tax: number } {
  const gross = money(qty(line.quantity) * line.unitPrice);
  const net = money(gross * (1 - line.discountPct / 100));
  return { gross, net, tax: money(net * (line.taxRate / 100)) };
}

export function totals(lines: readonly PricedLine[]) {
  let subtotal = 0;
  let discount = 0;
  let tax = 0;
  for (const line of lines) {
    const p = priceLine(line);
    subtotal += p.net;
    discount += p.gross - p.net;
    tax += p.tax;
  }
  return { subtotal: money(subtotal), discount: money(discount), tax: money(tax), total: money(subtotal + tax) };
}
