import ExcelJS from 'exceljs';
import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import type { ReadThroughCache } from '../../platform/cache/read-through.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { contains, Params, SUPPLY_SLUGS } from '../common.js';
import type { SupplyContext } from '../context.js';
import { type DocColumn, renderDocument } from '../documents.js';

const S = SUPPLY_SLUGS;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const reportQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  warehouseId: z.string().uuid().optional(),
  itemId: z.string().uuid().optional(),
  categoryId: z.string().uuid().optional(),
  vendorId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  limit: z.coerce.number().int().min(1).max(20000).default(5000),
});
export type ReportQuery = z.infer<typeof reportQuery>;
export const exportFormat = z.enum(['csv', 'xlsx', 'pdf']);

type ColType = 'text' | 'number' | 'money' | 'qty' | 'date' | 'percent';
type Col = { key: string; label: string; type?: ColType; cost?: boolean };
type ReportDef = {
  key: string;
  title: string;
  group: 'Inventory' | 'Procurement' | 'Vendors' | 'Assets' | 'Finance';
  slug: string;
  description: string;
  columns: Col[];
  build: (p: Params, q: ReportQuery) => string;
};

const range = (p: Params, q: ReportQuery, col: string, defaultDays = 90) => {
  const from = q.from ?? new Date(Date.now() - defaultDays * 86_400_000).toISOString().slice(0, 10);
  const to = q.to ?? new Date().toISOString().slice(0, 10);
  return `${col} >= ${p.add(from)}::date AND ${col} < ${p.add(to)}::date + 1`;
};
const opt = (p: Params, value: string | undefined, sql: (ph: string) => string) => (value ? ` AND ${sql(p.add(value))}` : '');

export const REPORTS: ReportDef[] = [
  {
    key: 'stock_valuation', title: 'Stock valuation', group: 'Inventory', slug: S.stock, description: 'On-hand quantity and value by item and warehouse.',
    columns: [
      { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'category', label: 'Category' }, { key: 'warehouse', label: 'Warehouse' },
      { key: 'onHand', label: 'On hand', type: 'qty' }, { key: 'reserved', label: 'Reserved', type: 'qty' }, { key: 'available', label: 'Available', type: 'qty' },
      { key: 'quarantined', label: 'Quarantine', type: 'qty' }, { key: 'damaged', label: 'Damaged', type: 'qty' },
      { key: 'avgCost', label: 'Avg cost', type: 'money', cost: true }, { key: 'value', label: 'Value', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT i.sku, i.name AS item, c.name AS category, w.name AS warehouse, sum(b.on_hand)::float AS "onHand", sum(b.reserved)::float AS reserved,
             sum(b.on_hand - b.reserved)::float AS available, sum(b.quarantined)::float AS quarantined, sum(b.damaged)::float AS damaged,
             CASE WHEN sum(b.on_hand) > 0 THEN (sum(b.value) / sum(b.on_hand))::float ELSE i.average_cost::float END AS "avgCost", sum(b.value)::float AS value
        FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id JOIN scm_warehouses w ON w.id = b.warehouse_id LEFT JOIN scm_categories c ON c.id = i.category_id
       WHERE b.workspace_id = $1 ${opt(p, q.warehouseId, (x) => `b.warehouse_id = ${x}`)}${opt(p, q.categoryId, (x) => `(i.category_id = ${x} OR i.subcategory_id = ${x})`)}${opt(p, q.itemId, (x) => `b.item_id = ${x}`)}
       GROUP BY i.id, c.name, w.name HAVING sum(b.on_hand) <> 0 OR sum(b.quarantined) <> 0 OR sum(b.damaged) <> 0 ORDER BY value DESC NULLS LAST`,
  },
  {
    key: 'stock_movements', title: 'Stock movement history', group: 'Inventory', slug: S.stock, description: 'Every ledger movement in the period (immutable).',
    columns: [
      { key: 'occurredAt', label: 'When', type: 'date' }, { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'warehouse', label: 'Warehouse' },
      { key: 'location', label: 'Bin' }, { key: 'movementType', label: 'Movement' }, { key: 'bucket', label: 'Bucket' }, { key: 'quantity', label: 'Qty', type: 'qty' },
      { key: 'balanceAfter', label: 'Balance', type: 'qty' }, { key: 'unitCost', label: 'Unit cost', type: 'money', cost: true }, { key: 'totalValue', label: 'Value', type: 'money', cost: true },
      { key: 'sourceRef', label: 'Reference' }, { key: 'reason', label: 'Reason' }, { key: 'actor', label: 'By' },
    ],
    build: (p, q) => `
      SELECT l.occurred_at::text AS "occurredAt", i.sku, i.name AS item, w.name AS warehouse, loc.full_code AS location, l.movement_type AS "movementType", l.bucket,
             l.quantity::float AS quantity, l.balance_after::float AS "balanceAfter", l.unit_cost::float AS "unitCost", l.total_value::float AS "totalValue",
             l.source_ref AS "sourceRef", coalesce(l.reason, l.reason_code) AS reason, trim(concat_ws(' ', u.first_name, u.last_name)) AS actor
        FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id JOIN scm_warehouses w ON w.id = l.warehouse_id
        LEFT JOIN scm_locations loc ON loc.id = l.location_id LEFT JOIN core_users u ON u.id = l.actor_id
       WHERE l.workspace_id = $1 AND ${range(p, q, 'l.occurred_at', 30)}${opt(p, q.warehouseId, (x) => `l.warehouse_id = ${x}`)}${opt(p, q.itemId, (x) => `l.item_id = ${x}`)}
       ORDER BY l.seq DESC`,
  },
  {
    key: 'low_stock', title: 'Low stock and reorder', group: 'Inventory', slug: S.stock, description: 'Items at or below their reorder level.',
    columns: [
      { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'available', label: 'Available', type: 'qty' }, { key: 'reorderLevel', label: 'Reorder level', type: 'qty' },
      { key: 'minStock', label: 'Min', type: 'qty' }, { key: 'reorderQty', label: 'Reorder qty', type: 'qty' }, { key: 'leadTimeDays', label: 'Lead time (d)', type: 'number' },
      { key: 'preferredVendor', label: 'Preferred vendor' }, { key: 'critical', label: 'Critical' },
    ],
    build: (p, q) => `
      SELECT i.sku, i.name AS item, coalesce(sum(b.on_hand - b.reserved), 0)::float AS available, i.reorder_level::float AS "reorderLevel", i.min_stock::float AS "minStock",
             i.reorder_qty::float AS "reorderQty", i.lead_time_days AS "leadTimeDays", v.name AS "preferredVendor", CASE WHEN i.is_critical THEN 'Yes' ELSE '' END AS critical
        FROM scm_items i LEFT JOIN scm_stock_balances b ON b.item_id = i.id ${q.warehouseId ? `AND b.warehouse_id = ${p.add(q.warehouseId)}` : ''}
        LEFT JOIN scm_vendors v ON v.id = i.preferred_vendor_id
       WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type IN ('stock','consumable','asset','spare_part') AND i.reorder_level IS NOT NULL
       GROUP BY i.id, v.name HAVING coalesce(sum(b.on_hand - b.reserved), 0) <= i.reorder_level ORDER BY i.is_critical DESC, coalesce(sum(b.on_hand - b.reserved), 0) - i.reorder_level`,
  },
  {
    key: 'inventory_aging', title: 'Inventory aging', group: 'Inventory', slug: S.stock, description: 'On-hand value bucketed by days since the last movement.',
    columns: [
      { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'onHand', label: 'On hand', type: 'qty' },
      { key: 'lastMovement', label: 'Last movement', type: 'date' }, { key: 'ageDays', label: 'Age (days)', type: 'number' }, { key: 'bucket', label: 'Bucket' },
      { key: 'value', label: 'Value', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT i.sku, i.name AS item, w.name AS warehouse, sum(b.on_hand)::float AS "onHand", max(b.last_movement_at)::date::text AS "lastMovement",
             (CURRENT_DATE - max(b.last_movement_at)::date)::int AS "ageDays",
             CASE WHEN CURRENT_DATE - max(b.last_movement_at)::date <= 30 THEN '0-30' WHEN CURRENT_DATE - max(b.last_movement_at)::date <= 90 THEN '31-90'
                  WHEN CURRENT_DATE - max(b.last_movement_at)::date <= 180 THEN '91-180' WHEN CURRENT_DATE - max(b.last_movement_at)::date <= 365 THEN '181-365' ELSE '365+' END AS bucket,
             sum(b.value)::float AS value
        FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id JOIN scm_warehouses w ON w.id = b.warehouse_id
       WHERE b.workspace_id = $1 AND b.on_hand > 0 ${opt(p, q.warehouseId, (x) => `b.warehouse_id = ${x}`)}
       GROUP BY i.id, w.name ORDER BY "ageDays" DESC NULLS LAST`,
  },
  {
    key: 'dead_stock', title: 'Dead and slow-moving stock', group: 'Inventory', slug: S.stock, description: 'Stock with no outbound movement in the window (default 180 days).',
    columns: [
      { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'onHand', label: 'On hand', type: 'qty' }, { key: 'lastIssue', label: 'Last outbound', type: 'date' },
      { key: 'outQty', label: 'Outbound in window', type: 'qty' }, { key: 'value', label: 'Value', type: 'money', cost: true },
    ],
    build: (p, q) => {
      const days = p.add(q.days ?? 180);
      return `
      WITH out AS (SELECT item_id, max(occurred_at) AS last_out, sum(-quantity) FILTER (WHERE occurred_at >= now() - (${days} || ' days')::interval) AS qty
                     FROM scm_stock_ledger WHERE workspace_id = $1 AND bucket = 'on_hand' AND quantity < 0 AND movement_type NOT IN ('transfer_out','inspection_accept') GROUP BY item_id)
      SELECT i.sku, i.name AS item, sum(b.on_hand)::float AS "onHand", o.last_out::date::text AS "lastIssue", coalesce(o.qty, 0)::float AS "outQty", sum(b.value)::float AS value
        FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id LEFT JOIN out o ON o.item_id = i.id
       WHERE b.workspace_id = $1 AND b.on_hand > 0 GROUP BY i.id, o.last_out, o.qty HAVING coalesce(o.qty, 0) = 0 ORDER BY value DESC NULLS LAST`;
    },
  },
  {
    key: 'expiring_batches', title: 'Expiring batches', group: 'Inventory', slug: S.stock, description: 'Batches expiring in the next N days (default 60).',
    columns: [
      { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'batchNo', label: 'Batch' }, { key: 'expiryDate', label: 'Expires', type: 'date' },
      { key: 'daysLeft', label: 'Days left', type: 'number' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'onHand', label: 'On hand', type: 'qty' }, { key: 'value', label: 'Value', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT i.sku, i.name AS item, bt.batch_no AS "batchNo", bt.expiry_date::text AS "expiryDate", (bt.expiry_date - CURRENT_DATE)::int AS "daysLeft", w.name AS warehouse,
             sum(b.on_hand + b.quarantined)::float AS "onHand", sum(b.value)::float AS value
        FROM scm_stock_balances b JOIN scm_batches bt ON bt.id = b.batch_id JOIN scm_items i ON i.id = b.item_id JOIN scm_warehouses w ON w.id = b.warehouse_id
       WHERE b.workspace_id = $1 AND (b.on_hand + b.quarantined) > 0 AND bt.expiry_date IS NOT NULL AND bt.expiry_date <= CURRENT_DATE + ${p.add(q.days ?? 60)}::int
       GROUP BY i.id, bt.id, w.name ORDER BY bt.expiry_date`,
  },
  {
    key: 'department_consumption', title: 'Department consumption', group: 'Inventory', slug: S.fulfillment, description: 'Issued quantity and cost by department and item.',
    columns: [
      { key: 'department', label: 'Department' }, { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'quantity', label: 'Issued', type: 'qty' },
      { key: 'issues', label: 'Issues', type: 'number' }, { key: 'value', label: 'Cost', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT coalesce(d.name, 'Unassigned') AS department, i.sku, i.name AS item, sum(-l.quantity)::float AS quantity, count(DISTINCT s.id)::int AS issues, sum(-l.total_value)::float AS value
        FROM scm_stock_ledger l JOIN scm_stock_issues s ON s.id = l.source_id AND l.source_type = 'issue' JOIN scm_items i ON i.id = l.item_id LEFT JOIN cfg_options d ON d.id = s.department_id
       WHERE l.workspace_id = $1 AND l.bucket = 'on_hand' AND ${range(p, q, 'l.occurred_at')}${opt(p, q.departmentId, (x) => `s.department_id = ${x}`)}
       GROUP BY d.name, i.id ORDER BY value DESC NULLS LAST`,
  },
  {
    key: 'po_status', title: 'Purchase order status', group: 'Procurement', slug: S.purchaseOrders, description: 'Orders in the period with receipt and invoice progress.',
    columns: [
      { key: 'number', label: 'PO' }, { key: 'vendor', label: 'Vendor' }, { key: 'orderDate', label: 'Ordered', type: 'date' }, { key: 'expected', label: 'Expected', type: 'date' },
      { key: 'status', label: 'Status' }, { key: 'total', label: 'Total', type: 'money', cost: true }, { key: 'currency', label: 'Cur' },
      { key: 'receivedPct', label: 'Received', type: 'percent' }, { key: 'invoicedPct', label: 'Invoiced', type: 'percent' }, { key: 'overdue', label: 'Overdue' },
    ],
    build: (p, q) => `
      SELECT po.number, v.name AS vendor, po.order_date::text AS "orderDate", po.expected_delivery_date::text AS expected, po.status, po.total::float AS total, po.currency,
             coalesce(round(100 * sum(l.received_qty) / nullif(sum(l.quantity), 0), 1), 0)::float AS "receivedPct",
             coalesce(round(100 * sum(l.invoiced_qty) / nullif(sum(l.quantity), 0), 1), 0)::float AS "invoicedPct",
             CASE WHEN po.expected_delivery_date < CURRENT_DATE AND po.status IN ('sent','confirmed','partially_received') THEN 'Yes' ELSE '' END AS overdue
        FROM scm_purchase_orders po JOIN scm_vendors v ON v.id = po.vendor_id LEFT JOIN scm_po_lines l ON l.po_id = po.id
       WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND ${range(p, q, 'po.order_date', 180)}${opt(p, q.vendorId, (x) => `po.vendor_id = ${x}`)}
       GROUP BY po.id, v.name ORDER BY po.order_date DESC`,
  },
  {
    key: 'spend_by_vendor', title: 'Spend by vendor', group: 'Procurement', slug: S.purchaseOrders, description: 'Committed (PO) and invoiced spend per vendor.',
    columns: [
      { key: 'vendor', label: 'Vendor' }, { key: 'orders', label: 'POs', type: 'number' }, { key: 'ordered', label: 'Ordered', type: 'money', cost: true },
      { key: 'invoiced', label: 'Invoiced', type: 'money', cost: true }, { key: 'paid', label: 'Paid', type: 'money', cost: true }, { key: 'sharePct', label: 'Share', type: 'percent' },
    ],
    build: (p, q) => {
      const r1 = range(p, q, 'po.order_date', 365);
      const r2 = range(p, q, 'i.invoice_date', 365);
      return `
      WITH o AS (SELECT po.vendor_id, count(*)::int AS orders, sum(po.total * po.exchange_rate) AS ordered FROM scm_purchase_orders po
                  WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND po.status NOT IN ('draft','pending_approval','rejected','cancelled') AND ${r1} GROUP BY po.vendor_id),
           inv AS (SELECT i.vendor_id, sum(CASE WHEN i.kind = 'credit_note' THEN -i.total ELSE i.total END) AS invoiced, sum(i.amount_paid) AS paid FROM scm_vendor_invoices i
                    WHERE i.workspace_id = $1 AND i.status IN ('approved','partially_paid','paid') AND ${r2} GROUP BY i.vendor_id)
      SELECT v.name AS vendor, coalesce(o.orders, 0) AS orders, coalesce(o.ordered, 0)::float AS ordered, coalesce(inv.invoiced, 0)::float AS invoiced, coalesce(inv.paid, 0)::float AS paid,
             round(100 * coalesce(o.ordered, 0) / nullif(sum(coalesce(o.ordered, 0)) OVER (), 0), 1)::float AS "sharePct"
        FROM scm_vendors v LEFT JOIN o ON o.vendor_id = v.id LEFT JOIN inv ON inv.vendor_id = v.id
       WHERE v.workspace_id = $1 AND (o.vendor_id IS NOT NULL OR inv.vendor_id IS NOT NULL) ORDER BY ordered DESC`;
    },
  },
  {
    key: 'requisition_cycle', title: 'Requisition cycle time', group: 'Procurement', slug: S.requisitions, description: 'Hours from submission to approval and to first PO.',
    columns: [
      { key: 'number', label: 'Requisition' }, { key: 'title', label: 'Title' }, { key: 'department', label: 'Department' }, { key: 'status', label: 'Status' },
      { key: 'submittedAt', label: 'Submitted', type: 'date' }, { key: 'approvalHours', label: 'To approval (h)', type: 'number' }, { key: 'orderHours', label: 'To PO (h)', type: 'number' },
      { key: 'estimatedTotal', label: 'Estimate', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT r.number, r.title, d.name AS department, r.status, r.submitted_at::text AS "submittedAt",
             round(extract(epoch FROM (r.approved_at - r.submitted_at)) / 3600, 1)::float AS "approvalHours",
             round(extract(epoch FROM ((SELECT min(po.created_at) FROM scm_purchase_orders po WHERE po.requisition_id = r.id) - r.submitted_at)) / 3600, 1)::float AS "orderHours",
             r.estimated_total::float AS "estimatedTotal"
        FROM scm_requisitions r LEFT JOIN cfg_options d ON d.id = r.department_id
       WHERE r.workspace_id = $1 AND r.deleted_at IS NULL AND r.submitted_at IS NOT NULL AND ${range(p, q, 'r.submitted_at', 180)}${opt(p, q.departmentId, (x) => `r.department_id = ${x}`)}
       ORDER BY r.submitted_at DESC`,
  },
  {
    key: 'price_variance', title: 'Purchase price variance', group: 'Procurement', slug: S.invoices, description: 'Invoice unit price against PO price from the latest three-way match.',
    columns: [
      { key: 'invoice', label: 'Invoice' }, { key: 'vendor', label: 'Vendor' }, { key: 'po', label: 'PO' }, { key: 'description', label: 'Line' },
      { key: 'poUnitPrice', label: 'PO price', type: 'money', cost: true }, { key: 'invoiceUnitPrice', label: 'Invoice price', type: 'money', cost: true },
      { key: 'priceVariancePct', label: 'Variance', type: 'percent' }, { key: 'amountVariance', label: 'Amount variance', type: 'money', cost: true }, { key: 'result', label: 'Result' },
    ],
    build: (p, q) => `
      SELECT i.number AS invoice, v.name AS vendor, po.number AS po, il.description, m.po_unit_price::float AS "poUnitPrice", m.invoice_unit_price::float AS "invoiceUnitPrice",
             m.price_variance_pct::float AS "priceVariancePct", m.amount_variance::float AS "amountVariance", m.result
        FROM scm_invoice_matches m JOIN scm_vendor_invoices i ON i.id = m.invoice_id JOIN scm_vendors v ON v.id = i.vendor_id
        LEFT JOIN scm_purchase_orders po ON po.id = i.po_id JOIN scm_invoice_lines il ON il.id = m.invoice_line_id
       WHERE m.workspace_id = $1 AND m.run_no = (SELECT max(run_no) FROM scm_invoice_matches x WHERE x.invoice_id = m.invoice_id)
         AND ${range(p, q, 'i.invoice_date', 180)}${opt(p, q.vendorId, (x) => `i.vendor_id = ${x}`)}
       ORDER BY abs(coalesce(m.price_variance_pct, 0)) DESC`,
  },
  {
    key: 'vendor_performance', title: 'Vendor performance', group: 'Vendors', slug: S.vendors, description: 'Latest vendor scorecard.',
    columns: [
      { key: 'vendor', label: 'Vendor' }, { key: 'status', label: 'Status' }, { key: 'orders', label: 'Orders', type: 'number' }, { key: 'onTimeRate', label: 'On time', type: 'percent' },
      { key: 'fulfillmentRate', label: 'Fulfilment', type: 'percent' }, { key: 'qualityRate', label: 'Quality', type: 'percent' }, { key: 'returnRate', label: 'Returns', type: 'percent' },
      { key: 'avgResponseHours', label: 'RFQ response (h)', type: 'number' }, { key: 'overall', label: 'Score', type: 'number' },
    ],
    build: () => `
      SELECT v.name AS vendor, v.status, s.orders, s.on_time_rate::float AS "onTimeRate", s.fulfillment_rate::float AS "fulfillmentRate", s.quality_rate::float AS "qualityRate",
             s.return_rate::float AS "returnRate", s.avg_response_hours::float AS "avgResponseHours", s.overall::float AS overall
        FROM scm_vendors v LEFT JOIN LATERAL (SELECT * FROM scm_vendor_scores s WHERE s.vendor_id = v.id ORDER BY s.computed_at DESC LIMIT 1) s ON true
       WHERE v.workspace_id = $1 AND v.deleted_at IS NULL ORDER BY s.overall DESC NULLS LAST, v.name`,
  },
  {
    key: 'asset_register', title: 'Asset register', group: 'Assets', slug: S.assets, description: 'All assets with assignment, value and warranty.',
    columns: [
      { key: 'tag', label: 'Tag' }, { key: 'name', label: 'Asset' }, { key: 'category', label: 'Category' }, { key: 'serial', label: 'Serial' }, { key: 'status', label: 'Status' },
      { key: 'condition', label: 'Condition' }, { key: 'assignedTo', label: 'Assigned to' }, { key: 'purchaseDate', label: 'Purchased', type: 'date' },
      { key: 'purchaseValue', label: 'Cost', type: 'money', cost: true }, { key: 'currentValue', label: 'Book value', type: 'money', cost: true }, { key: 'warrantyEnd', label: 'Warranty end', type: 'date' },
    ],
    build: (p, q) => `
      SELECT a.asset_tag AS tag, a.name, c.name AS category, a.serial_number AS serial, a.status, a.condition, trim(concat_ws(' ', e.first_name, e.last_name)) AS "assignedTo",
             a.purchase_date::text AS "purchaseDate", a.purchase_value::float AS "purchaseValue", a.current_value::float AS "currentValue", a.warranty_end::text AS "warrantyEnd"
        FROM peo_assets a LEFT JOIN scm_asset_categories c ON c.id = a.asset_category_id LEFT JOIN peo_employees e ON e.id = a.assigned_to
       WHERE a.workspace_id = $1 AND a.deleted_at IS NULL ${opt(p, q.categoryId, (x) => `a.asset_category_id = ${x}`)} ORDER BY a.asset_tag`,
  },
  {
    key: 'asset_assignments', title: 'Asset assignment history', group: 'Assets', slug: S.assets, description: 'Assignments started in the period.',
    columns: [
      { key: 'tag', label: 'Tag' }, { key: 'asset', label: 'Asset' }, { key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'status', label: 'Status' },
      { key: 'assignedAt', label: 'Assigned', type: 'date' }, { key: 'expectedReturn', label: 'Due back', type: 'date' }, { key: 'returnedAt', label: 'Returned', type: 'date' },
      { key: 'conditionOut', label: 'Out' }, { key: 'conditionIn', label: 'In' },
    ],
    build: (p, q) => `
      SELECT a.asset_tag AS tag, a.name AS asset, trim(concat_ws(' ', e.first_name, e.last_name)) AS employee, d.name AS department, s.status, s.assigned_at::text AS "assignedAt",
             s.expected_return_on::text AS "expectedReturn", s.returned_at::text AS "returnedAt", s.condition_out AS "conditionOut", s.condition_in AS "conditionIn"
        FROM scm_asset_assignments s JOIN peo_assets a ON a.id = s.asset_id LEFT JOIN peo_employees e ON e.id = s.employee_id LEFT JOIN cfg_options d ON d.id = s.department_id
       WHERE s.workspace_id = $1 AND ${range(p, q, 's.created_at', 365)}${opt(p, q.departmentId, (x) => `s.department_id = ${x}`)} ORDER BY s.created_at DESC`,
  },
  {
    key: 'depreciation', title: 'Depreciation schedule', group: 'Assets', slug: S.assets, description: 'Posted depreciation by period.',
    columns: [
      { key: 'periodEnd', label: 'Period end', type: 'date' }, { key: 'tag', label: 'Tag' }, { key: 'asset', label: 'Asset' }, { key: 'method', label: 'Method' },
      { key: 'openingValue', label: 'Opening', type: 'money', cost: true }, { key: 'amount', label: 'Depreciation', type: 'money', cost: true },
      { key: 'closingValue', label: 'Closing', type: 'money', cost: true }, { key: 'accumulated', label: 'Accumulated', type: 'money', cost: true },
    ],
    build: (p, q) => `
      SELECT d.period_end::text AS "periodEnd", a.asset_tag AS tag, a.name AS asset, d.method, d.opening_value::float AS "openingValue", d.amount::float AS amount,
             d.closing_value::float AS "closingValue", d.accumulated::float AS accumulated
        FROM scm_asset_depreciation d JOIN peo_assets a ON a.id = d.asset_id
       WHERE d.workspace_id = $1 AND ${range(p, q, 'd.period_end', 365)} ORDER BY d.period_end DESC, a.asset_tag`,
  },
  {
    key: 'maintenance_cost', title: 'Maintenance cost and downtime', group: 'Assets', slug: S.maintenance, description: 'Completed work orders with cost and downtime.',
    columns: [
      { key: 'number', label: 'Work order' }, { key: 'tag', label: 'Asset' }, { key: 'kind', label: 'Type' }, { key: 'status', label: 'Status' }, { key: 'completedAt', label: 'Completed', type: 'date' },
      { key: 'labourCost', label: 'Labour', type: 'money', cost: true }, { key: 'partsCost', label: 'Parts', type: 'money', cost: true }, { key: 'downtimeHours', label: 'Downtime (h)', type: 'number' },
      { key: 'warranty', label: 'Warranty' },
    ],
    build: (p, q) => `
      SELECT o.number, a.asset_tag AS tag, o.kind, o.status, o.completed_at::text AS "completedAt", o.labour_cost::float AS "labourCost", o.parts_cost::float AS "partsCost",
             round(coalesce(o.downtime_minutes, 0) / 60.0, 1)::float AS "downtimeHours", CASE WHEN o.warranty_claim THEN 'Yes' ELSE '' END AS warranty
        FROM scm_maintenance_orders o JOIN peo_assets a ON a.id = o.asset_id
       WHERE o.workspace_id = $1 AND ${range(p, q, 'o.created_at', 365)} ORDER BY o.created_at DESC`,
  },
  {
    key: 'budget_utilization', title: 'Budget utilization', group: 'Finance', slug: S.budgets, description: 'Allocated, reserved, committed and spent per budget.',
    columns: [
      { key: 'code', label: 'Code' }, { key: 'name', label: 'Budget' }, { key: 'department', label: 'Department' }, { key: 'period', label: 'Period' },
      { key: 'allocated', label: 'Allocated', type: 'money' }, { key: 'reserved', label: 'Reserved', type: 'money' }, { key: 'committed', label: 'Committed', type: 'money' },
      { key: 'spent', label: 'Spent', type: 'money' }, { key: 'available', label: 'Available', type: 'money' }, { key: 'utilizationPct', label: 'Used', type: 'percent' },
    ],
    build: (p, q) => `
      SELECT b.code, b.name, d.name AS department, b.period_start::text || ' – ' || b.period_end::text AS period, b.allocated::float AS allocated, b.reserved::float AS reserved,
             b.committed::float AS committed, b.spent::float AS spent, (b.allocated - b.reserved - b.committed - b.spent)::float AS available,
             CASE WHEN b.allocated > 0 THEN round(100 * (b.reserved + b.committed + b.spent) / b.allocated, 1)::float ELSE 0 END AS "utilizationPct"
        FROM scm_budgets b LEFT JOIN cfg_options d ON d.id = b.department_id
       WHERE b.workspace_id = $1 AND b.deleted_at IS NULL ${opt(p, q.departmentId, (x) => `b.department_id = ${x}`)} ORDER BY "utilizationPct" DESC`,
  },
  {
    key: 'payables_aging', title: 'Payables aging', group: 'Finance', slug: S.invoices, description: 'Outstanding approved invoices by days past due.',
    columns: [
      { key: 'vendor', label: 'Vendor' }, { key: 'invoice', label: 'Invoice' }, { key: 'vendorInvoiceNo', label: 'Vendor ref' }, { key: 'dueDate', label: 'Due', type: 'date' },
      { key: 'daysPastDue', label: 'Days past due', type: 'number' }, { key: 'bucket', label: 'Bucket' }, { key: 'outstanding', label: 'Outstanding', type: 'money' }, { key: 'currency', label: 'Cur' },
    ],
    build: (p, q) => `
      SELECT v.name AS vendor, i.number AS invoice, i.vendor_invoice_no AS "vendorInvoiceNo", i.due_date::text AS "dueDate", greatest(CURRENT_DATE - i.due_date, 0)::int AS "daysPastDue",
             CASE WHEN i.due_date >= CURRENT_DATE THEN 'Current' WHEN CURRENT_DATE - i.due_date <= 30 THEN '1-30' WHEN CURRENT_DATE - i.due_date <= 60 THEN '31-60'
                  WHEN CURRENT_DATE - i.due_date <= 90 THEN '61-90' ELSE '90+' END AS bucket, (i.total - i.amount_paid)::float AS outstanding, i.currency
        FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id
       WHERE i.workspace_id = $1 AND i.kind = 'invoice' AND i.status IN ('approved','partially_paid','on_hold') AND i.total > i.amount_paid
             ${opt(p, q.vendorId, (x) => `i.vendor_id = ${x}`)} ORDER BY i.due_date`,
  },
];

const REPORT_INDEX = new Map(REPORTS.map((r) => [r.key, r]));

/** Overview sections, each shown only to readers of its module. */
const OVERVIEW_SECTIONS = [S.stock, S.purchaseOrders, S.requisitions, S.assets, S.licenses, S.invoices, S.budgets, S.contracts] as const;

export class AnalyticsService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly cache: ReadThroughCache | null = null,
  ) {}

  catalog(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.analytics);
      return REPORTS.filter((r) => this.ctx.access.can(scope, r.slug, AccessLevel.READ)).map((r) => ({
        key: r.key, title: r.title, group: r.group, description: r.description, columns: this.visibleColumns(scope, r).map(({ key, label, type }) => ({ key, label, type: type ?? 'text' })),
      }));
    });
  }

  /** Workspace-scoped people and department pickers for supply forms (owners, delegates). */
  directory(actor: Actor, workspaceId: string, q: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.dashboard);
      const term = q?.trim() ? contains(q.trim()) : null;
      const people = await tx.query<{ id: string; name: string; email: string }>(
          `SELECT u.id, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.email
             FROM core_members m JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
            WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
              AND ($2::text IS NULL OR concat_ws(' ', u.first_name, u.last_name, u.email) ILIKE $2)
            ORDER BY u.first_name, u.last_name LIMIT 25`,
          [workspaceId, term],
      );
      const departments = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM cfg_options WHERE kind = 'department' AND (organization_id = $1 OR organization_id IS NULL) ORDER BY position, name`,
        [scope.organizationId],
      );
      return { people, departments };
    });
  }

  private visibleColumns(scope: SupplyScope, r: ReportDef): Col[] {
    const cost = this.ctx.access.canSeeCost(scope);
    return r.columns.filter((c) => cost || !c.cost);
  }

  async run(actor: Actor, workspaceId: string, key: string, query: ReportQuery) {
    return this.ctx.sql.read(async (tx) => {
      const { def, scope } = await this.resolve(tx, actor, workspaceId, key);
      return { key, title: def.title, ...(await this.execute(tx, scope, def, query)) };
    });
  }

  private async resolve(tx: SqlExecutor, actor: Actor, workspaceId: string, key: string) {
    const def = REPORT_INDEX.get(key);
    if (!def) throw new NotFoundError('Report', key);
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.analytics);
    this.ctx.access.require(scope, def.slug, AccessLevel.READ, `You cannot view the ${def.title} report`);
    return { def, scope };
  }

  private async execute(tx: SqlExecutor, scope: SupplyScope, def: ReportDef, query: ReportQuery) {
    const p = new Params([scope.workspaceId]);
    const sql = `${def.build(p, query)} LIMIT ${Math.min(query.limit, 20000)}`;
    const columns = this.visibleColumns(scope, def);
    const raw = await tx.query<Record<string, unknown>>(sql, p.values);
    const rows = raw.map((r) => Object.fromEntries(columns.map((c) => [c.key, r[c.key] ?? null])));
    const totals: Record<string, number> = {};
    for (const c of columns) {
      if (c.type === 'money' || (c.type === 'qty' && !/balance/i.test(c.key))) totals[c.key] = Math.round(rows.reduce((s, r) => s + Number(r[c.key] ?? 0), 0) * 100) / 100;
    }
    return { columns: columns.map(({ key, label, type }) => ({ key, label, type: type ?? 'text' })), rows, totals, truncated: raw.length >= query.limit, generatedAt: new Date().toISOString() };
  }

  async export(actor: Actor, workspaceId: string, key: string, query: ReportQuery, format: z.infer<typeof exportFormat>): Promise<{ body: Buffer; contentType: string; filename: string }> {
    const { def, result, org } = await this.ctx.sql.read(async (tx) => {
      const { def, scope } = await this.resolve(tx, actor, workspaceId, key);
      const result = await this.execute(tx, scope, def, query);
      const org = await tx.query<{ name: string }>(`SELECT name FROM core_organizations WHERE id = $1`, [scope.organizationId]);
      return { def, result, org: org[0]?.name ?? '' };
    });
    const stamp = new Date().toISOString().slice(0, 10);
    const base = `${def.key}-${stamp}`;
    if (format === 'csv') {
      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? '' : String(v);
        const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
        return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
      };
      const lines = [result.columns.map((c) => esc(c.label)).join(','), ...result.rows.map((r) => result.columns.map((c) => esc(r[c.key])).join(','))];
      return { body: Buffer.from(`\uFEFF${lines.join('\r\n')}`, 'utf8'), contentType: 'text/csv; charset=utf-8', filename: `${base}.csv` };
    }
    if (format === 'xlsx') {
      const book = new ExcelJS.Workbook();
      book.creator = 'Holqen Supply';
      const sheet = book.addWorksheet(def.title.slice(0, 31));
      sheet.columns = result.columns.map((c) => ({ header: c.label, key: c.key, width: Math.max(10, Math.min(40, c.label.length + 6)) }));
      for (const r of result.rows) sheet.addRow(r);
      sheet.getRow(1).font = { bold: true };
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
      result.columns.forEach((c, i) => {
        const col = sheet.getColumn(i + 1);
        if (c.type === 'money') col.numFmt = '#,##0.00';
        else if (c.type === 'qty') col.numFmt = '#,##0.####';
        else if (c.type === 'percent') col.numFmt = '0.0"%"';
      });
      if (Object.keys(result.totals).length > 0) {
        const row = sheet.addRow(Object.fromEntries(result.columns.map((c, i) => [c.key, i === 0 ? 'Total' : result.totals[c.key] ?? null])));
        row.font = { bold: true };
      }
      const body = Buffer.from(await book.xlsx.writeBuffer());
      return { body, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${base}.xlsx` };
    }
    const cols = result.columns.slice(0, 9);
    const width = 515 / cols.length;
    const columns: DocColumn[] = cols.map((c) => ({ key: c.key, label: c.label, width, align: ['money', 'qty', 'number', 'percent'].includes(c.type) ? 'right' : 'left' }));
    const fmt = (v: unknown, type: string) => {
      if (v === null || v === undefined) return '';
      if (type === 'money') return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (type === 'percent') return `${Number(v).toFixed(1)}%`;
      if (type === 'date') return String(v).slice(0, 10);
      return String(v);
    };
    const body = await renderDocument({
      title: 'Report', number: def.title, organizationName: org, subtitle: [query.from && `From ${query.from}`, query.to && `to ${query.to}`].filter(Boolean).join(' ') || null,
      columns, rows: result.rows.slice(0, 2000).map((r) => Object.fromEntries(cols.map((c) => [c.key, fmt(r[c.key], c.type)]))),
      totals: Object.entries(result.totals).filter(([k]) => cols.some((c) => c.key === k)).map(([k, v]) => [cols.find((c) => c.key === k)!.label, fmt(v, 'money')]),
      footer: `${result.rows.length} rows · generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC${result.columns.length > cols.length ? ' · export to Excel for all columns' : ''}`,
    });
    return { body, contentType: 'application/pdf', filename: `${base}.pdf` };
  }

  /** Find records across Supply by name, number, code or serial; only modules the user can read are searched. */
  async search(actor: Actor, workspaceId: string, q: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.dashboard);
      const can = (slug: string) => this.ctx.access.can(scope, slug, AccessLevel.READ);
      const term = q.trim();
      if (term.length < 2) return { query: term, hits: [] };
      const rank = (col: string) => `CASE WHEN lower(${col}) = lower($2) THEN 0 WHEN ${col} ILIKE $2 || '%' THEN 1 ELSE 2 END`;
      const parts: string[] = [];
      const part = (slug: string, sql: string) => {
        if (can(slug)) parts.push(`(${sql} LIMIT 5)`);
      };
      part(S.items, `SELECT 'item' AS kind, i.id, i.name AS title, concat_ws(' · ', i.sku, i.brand) AS detail, least(${rank('i.sku')}, ${rank('i.name')}) AS rank
          FROM scm_items i WHERE i.workspace_id = $1 AND i.deleted_at IS NULL AND (i.name ILIKE $3 OR i.sku ILIKE $3 OR i.barcode = $2 OR i.item_code ILIKE $3 OR i.model_number ILIKE $3)
         ORDER BY rank, i.name`);
      part(S.vendors, `SELECT 'vendor', v.id, v.name, concat_ws(' · ', v.code, v.city, v.status), least(${rank('v.name')}, ${rank('coalesce(v.code, \'\')')})
          FROM scm_vendors v WHERE v.workspace_id = $1 AND v.deleted_at IS NULL AND (v.name ILIKE $3 OR v.legal_name ILIKE $3 OR v.code ILIKE $3 OR v.email ILIKE $3 OR v.tax_id = $2)
         ORDER BY 5, v.name`);
      part(S.purchaseOrders, `SELECT 'purchase_order', po.id, po.number, concat_ws(' · ', v.name, replace(po.status, '_', ' ')), ${rank('po.number')}
          FROM scm_purchase_orders po JOIN scm_vendors v ON v.id = po.vendor_id WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND (po.number ILIKE $3 OR v.name ILIKE $3)
         ORDER BY 5, po.created_at DESC`);
      part(S.requisitions, `SELECT 'requisition', r.id, coalesce(r.title, r.number), concat_ws(' · ', r.number, replace(r.status, '_', ' ')), least(${rank('r.number')}, ${rank('coalesce(r.title, \'\')')})
          FROM scm_requisitions r WHERE r.workspace_id = $1 AND r.deleted_at IS NULL AND (r.number ILIKE $3 OR r.title ILIKE $3 OR r.project_ref ILIKE $3)
         ORDER BY 5, r.created_at DESC`);
      part(S.assets, `SELECT 'asset', a.id, a.name, concat_ws(' · ', a.asset_tag, a.serial_number, trim(concat_ws(' ', e.first_name, e.last_name))),
                least(${rank('a.asset_tag')}, ${rank('coalesce(a.serial_number, \'\')')}, ${rank('a.name')})
          FROM peo_assets a LEFT JOIN peo_employees e ON e.id = a.assigned_to
         WHERE a.workspace_id = $1 AND a.deleted_at IS NULL
           AND (a.name ILIKE $3 OR a.asset_tag ILIKE $3 OR a.serial_number ILIKE $3 OR a.hostname ILIKE $3 OR a.model ILIKE $3 OR concat_ws(' ', e.first_name, e.last_name) ILIKE $3)
         ORDER BY 5, a.name`);
      part(S.contracts, `SELECT 'contract', c.id, c.title, concat_ws(' · ', c.number, v.name), least(${rank('c.number')}, ${rank('c.title')})
          FROM scm_contracts c LEFT JOIN scm_vendors v ON v.id = c.vendor_id WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND (c.number ILIKE $3 OR c.title ILIKE $3 OR v.name ILIKE $3)
         ORDER BY 5, c.created_at DESC`);
      part(S.invoices, `SELECT 'invoice', i.id, coalesce(i.vendor_invoice_no, i.number), concat_ws(' · ', i.number, v.name, replace(i.status, '_', ' ')),
                least(${rank('i.number')}, ${rank('coalesce(i.vendor_invoice_no, \'\')')})
          FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id WHERE i.workspace_id = $1 AND (i.number ILIKE $3 OR i.vendor_invoice_no ILIKE $3)
         ORDER BY 5, i.created_at DESC`);
      part(S.rfqs, `SELECT 'rfq', r.id, r.title, concat_ws(' · ', r.number, r.status), least(${rank('r.number')}, ${rank('r.title')})
          FROM scm_rfqs r WHERE r.workspace_id = $1 AND (r.number ILIKE $3 OR r.title ILIKE $3)
         ORDER BY 5, r.created_at DESC`);
      part(S.maintenance, `SELECT 'repair', m.id, m.title, concat_ws(' · ', m.number, a.asset_tag, replace(m.status, '_', ' ')), least(${rank('m.number')}, ${rank('m.title')})
          FROM scm_maintenance_orders m JOIN peo_assets a ON a.id = m.asset_id WHERE m.workspace_id = $1 AND (m.number ILIKE $3 OR m.title ILIKE $3 OR a.asset_tag ILIKE $3)
         ORDER BY 5, m.created_at DESC`);
      part(S.licenses, `SELECT 'license', l.id, l.name, concat_ws(' · ', l.publisher, l.status), ${rank('l.name')}
          FROM scm_software_licenses l WHERE l.workspace_id = $1 AND l.deleted_at IS NULL AND (l.name ILIKE $3 OR l.publisher ILIKE $3)
         ORDER BY 5, l.name`);
      if (parts.length === 0) return { query: term, hits: [] };
      const pattern = contains(term);
      const hits = await tx.query<{ kind: string; id: string; title: string; detail: string | null; rank: number }>(parts.join(' UNION ALL '), [workspaceId, term, pattern]);
      return { query: term, hits: hits.sort((a, b) => a.rank - b.rank) };
    });
  }

  /** Cross-module to-do counts for the signed-in user; each entry only appears for modules they can read. */
  async briefing(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.dashboard);
      const can = (slug: string) => this.ctx.access.can(scope, slug, AccessLevel.READ);
      const items: { key: string; count: number; urgent: number; href: string }[] = [];
      const add = async (key: string, href: string, sql: string, params: unknown[] = [workspaceId]) => {
        const r = (await tx.query<{ count: number; urgent: number }>(sql, params))[0];
        items.push({ key, href, count: r?.count ?? 0, urgent: r?.urgent ?? 0 });
      };
      await add(
        'approvals', 'approvals',
        `SELECT count(*)::int AS count, count(*) FILTER (WHERE s.due_at < now())::int AS urgent
           FROM core_approval_requests r JOIN core_approval_steps s ON s.request_id = r.id AND s.position = r.current_step AND s.status = 'pending'
          WHERE r.workspace_id = $1 AND r.status = 'pending' AND left(r.entity_type, 4) = 'scm.'
            AND EXISTS (SELECT 1 FROM core_approval_step_approvers a WHERE a.step_id = s.id AND a.user_id = $2 AND a.status = 'pending')`,
        [workspaceId, actor.userId],
      );
      if (can(S.invoices)) {
        await add('bills', 'invoices',
          `SELECT count(*) FILTER (WHERE due_date <= CURRENT_DATE + 7 OR status = 'exception')::int AS count,
                  count(*) FILTER (WHERE due_date < CURRENT_DATE OR status = 'exception')::int AS urgent
             FROM scm_vendor_invoices WHERE workspace_id = $1 AND status NOT IN ('paid','cancelled','rejected','draft') AND total > amount_paid`);
      }
      if (can(S.purchaseOrders)) {
        await add('late_orders', 'purchase-orders',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE expected_delivery_date < CURRENT_DATE - 7)::int AS urgent FROM scm_purchase_orders
            WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('sent','confirmed','partially_received') AND expected_delivery_date < CURRENT_DATE`);
      }
      if (can(S.receiving)) {
        await add('inspections', 'receiving',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE received_at < now() - interval '2 days')::int AS urgent FROM scm_goods_receipts
            WHERE workspace_id = $1 AND status = 'pending_inspection'`);
      }
      if (can(S.stock)) {
        await add('low_stock', 'items?stock=low',
          `SELECT count(*)::int AS count, 0 AS urgent FROM scm_reorder_suggestions WHERE workspace_id = $1 AND status = 'open'`);
      }
      if (can(S.reservations)) {
        await add('holds', 'reservations',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE expires_at < now() + interval '24 hours')::int AS urgent FROM scm_reservations
            WHERE workspace_id = $1 AND status IN ('active','partially_fulfilled') AND expires_at < now() + interval '48 hours'`);
      }
      if (can(S.contracts)) {
        await add('contracts', 'contracts',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE NOT auto_renew)::int AS urgent FROM scm_contracts
            WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
              AND coalesce(renewal_date, end_date) - coalesce(notice_days, 0) <= CURRENT_DATE + 7 AND coalesce(renewal_date, end_date) >= CURRENT_DATE`);
      }
      if (can(S.licenses)) {
        await add('licenses', 'licenses',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE NOT auto_renew)::int AS urgent FROM scm_software_licenses
            WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' AND coalesce(renewal_date, expiry_date) BETWEEN CURRENT_DATE AND CURRENT_DATE + 30`);
      }
      if (can(S.budgets)) {
        await add('budgets', 'budgets',
          `SELECT count(*) FILTER (WHERE spent + committed + reserved >= allocated * 0.9)::int AS count,
                  count(*) FILTER (WHERE spent + committed + reserved > allocated)::int AS urgent
             FROM scm_budgets WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' AND allocated > 0`);
      }
      if (can(S.maintenance)) {
        await add('repairs', 'maintenance',
          `SELECT count(*)::int AS count, count(*) FILTER (WHERE due_by < CURRENT_DATE OR priority IN ('high','urgent','critical'))::int AS urgent FROM scm_maintenance_orders
            WHERE workspace_id = $1 AND status NOT IN ('completed','cancelled')`);
      }
      if (can(S.automation)) {
        await add('automation', 'automation',
          `SELECT count(*)::int AS count, count(*)::int AS urgent FROM scm_automation_rules
            WHERE workspace_id = $1 AND is_enabled AND (last_result->>'ok') = 'false'`);
      }
      return { items };
    });
  }

  /** Executive dashboard: every widget is a live aggregate, cost figures masked without cost visibility. */
  async dashboard(actor: Actor, workspaceId: string) {
    const scope = await this.ctx.sql.read((tx) => this.ctx.access.scope(tx, actor, workspaceId, S.dashboard));
    const cost = this.ctx.access.canSeeCost(scope);
    const sections = OVERVIEW_SECTIONS.filter((slug) => this.ctx.access.can(scope, slug, AccessLevel.READ));
    // Workspace figures are shared by everyone with the same visibility; approvals are per user.
    const load = () => this.overviewSections(workspaceId, new Set(sections), cost, scope.settings.baseCurrency);
    const shared = this.cache ? await this.cache.get(`overview:${workspaceId}:${cost ? 'cost' : 'qty'}:${sections.join(',')}`, load) : await load();
    const myApprovals = await this.ctx.sql.read((tx) =>
      tx.query<{ entityType: string; count: number }>(
        `SELECT r.entity_type AS "entityType", count(*)::int AS count FROM core_approval_requests r
          WHERE r.workspace_id = $1 AND r.status = 'pending' AND r.entity_type LIKE 'scm.%'
            AND EXISTS (SELECT 1 FROM core_approval_step_approvers a JOIN core_approval_steps st ON st.id = a.step_id
                         WHERE a.request_id = r.id AND a.user_id = $2 AND a.status = 'pending' AND st.status = 'pending')
          GROUP BY r.entity_type`,
        [workspaceId, actor.userId],
      ),
    );
    return { ...shared, myApprovals };
  }

  private async overviewSections(workspaceId: string, readable: ReadonlySet<string>, cost: boolean, currency: string): Promise<Record<string, unknown>> {
    return this.ctx.sql.read(async (tx) => {
      const can = (slug: string) => readable.has(slug);
      const out: Record<string, unknown> = { currency, canSeeCost: cost };
      if (can(S.stock)) {
        const inv = await tx.query<Record<string, number>>(
          `SELECT coalesce(sum(b.value), 0)::float AS value, count(DISTINCT b.item_id) FILTER (WHERE b.on_hand > 0)::int AS "stockedItems",
                  coalesce(sum(b.quarantined), 0)::float AS quarantined, coalesce(sum(b.reserved), 0)::float AS reserved
             FROM scm_stock_balances b WHERE b.workspace_id = $1`,
          [workspaceId],
        );
        const low = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_reorder_suggestions WHERE workspace_id = $1 AND status = 'open'`, [workspaceId]);
        const expiring = await tx.query<{ n: number }>(
          `SELECT count(DISTINCT b.batch_id)::int AS n FROM scm_stock_balances b JOIN scm_batches bt ON bt.id = b.batch_id
            WHERE b.workspace_id = $1 AND b.on_hand > 0 AND bt.expiry_date <= CURRENT_DATE + 30`,
          [workspaceId],
        );
        const trend = await tx.query(
          `WITH f AS (
             SELECT l.occurred_at::date AS day,
                    sum(l.quantity) FILTER (WHERE l.quantity > 0) AS qin, -sum(l.quantity) FILTER (WHERE l.quantity < 0) AS qout,
                    sum(l.total_value) FILTER (WHERE l.quantity > 0) AS vin, -sum(l.total_value) FILTER (WHERE l.quantity < 0) AS vout
               FROM scm_stock_ledger l
              WHERE l.workspace_id = $1 AND l.bucket = 'on_hand' AND l.occurred_at >= CURRENT_DATE - 29
                AND l.movement_type NOT IN ('transfer_in','transfer_out','inspection_accept')
              GROUP BY 1)
           SELECT d::date::text AS day, coalesce(f.qin, 0)::float AS "inQty", coalesce(f.qout, 0)::float AS "outQty",
                  ${cost ? 'coalesce(f.vin, 0)::float' : 'NULL::float'} AS "inValue", ${cost ? 'coalesce(f.vout, 0)::float' : 'NULL::float'} AS "outValue"
             FROM generate_series(CURRENT_DATE - 29, CURRENT_DATE, interval '1 day') d LEFT JOIN f ON f.day = d::date
            ORDER BY d`,
          [workspaceId],
        );
        const byCategory = cost
          ? await tx.query(
            `SELECT coalesce(c.name, 'Uncategorised') AS category, sum(b.value)::float AS value FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id
               LEFT JOIN scm_categories c ON c.id = i.category_id WHERE b.workspace_id = $1 GROUP BY c.name HAVING sum(b.value) > 0 ORDER BY value DESC LIMIT 8`,
            [workspaceId],
          )
          : [];
        const recent = await tx.query(
          `SELECT l.occurred_at AS "occurredAt", i.sku, i.name AS item, l.movement_type AS "movementType", l.quantity::float AS quantity, w.name AS warehouse, l.source_ref AS "sourceRef"
             FROM scm_stock_ledger l JOIN scm_items i ON i.id = l.item_id JOIN scm_warehouses w ON w.id = l.warehouse_id
            WHERE l.workspace_id = $1 ORDER BY l.seq DESC LIMIT 10`,
          [workspaceId],
        );
        const s = inv[0] ?? {};
        out.inventory = { value: cost ? s.value : null, stockedItems: s.stockedItems, quarantined: s.quarantined, reserved: s.reserved, lowStock: low[0]?.n ?? 0, expiringBatches: expiring[0]?.n ?? 0, trend, byCategory, recent };
      }
      if (can(S.purchaseOrders) || can(S.requisitions)) {
        const proc = await tx.query<Record<string, number>>(
          `SELECT (SELECT count(*) FROM scm_requisitions WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('pending_approval'))::int AS "requisitionsPending",
                  (SELECT count(*) FROM scm_requisitions WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('approved','sourcing','partially_ordered'))::int AS "toSource",
                  (SELECT count(*) FROM scm_purchase_orders WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('approved','sent','confirmed','partially_received'))::int AS "openPos",
                  (SELECT coalesce(sum(total * exchange_rate), 0) FROM scm_purchase_orders WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('approved','sent','confirmed','partially_received'))::float AS "openPoValue",
                  (SELECT count(*) FROM scm_purchase_orders WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('sent','confirmed','partially_received') AND expected_delivery_date < CURRENT_DATE)::int AS "overduePos",
                  (SELECT count(*) FROM scm_goods_receipts WHERE workspace_id = $1 AND status = 'pending_inspection')::int AS "pendingInspections",
                  (SELECT count(*) FROM scm_rfqs WHERE workspace_id = $1 AND status = 'sent')::int AS "openRfqs"`,
          [workspaceId],
        );
        const spend = cost
          ? await tx.query(
            `SELECT to_char(date_trunc('month', po.order_date), 'YYYY-MM') AS month, sum(po.total * po.exchange_rate)::float AS amount FROM scm_purchase_orders po
              WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND po.status NOT IN ('draft','pending_approval','rejected','cancelled') AND po.order_date >= date_trunc('month', CURRENT_DATE) - interval '11 months'
              GROUP BY 1 ORDER BY 1`,
            [workspaceId],
          )
          : [];
        const topVendors = cost
          ? await tx.query(
            `SELECT v.name AS vendor, sum(po.total * po.exchange_rate)::float AS amount FROM scm_purchase_orders po JOIN scm_vendors v ON v.id = po.vendor_id
              WHERE po.workspace_id = $1 AND po.deleted_at IS NULL AND po.status NOT IN ('draft','pending_approval','rejected','cancelled') AND po.order_date >= CURRENT_DATE - 365
              GROUP BY v.name ORDER BY amount DESC LIMIT 5`,
            [workspaceId],
          )
          : [];
        const p = proc[0] ?? {};
        out.procurement = { ...p, openPoValue: cost ? p.openPoValue : null, spendByMonth: spend, topVendors };
      }
      if (can(S.assets)) {
        const byStatus = await tx.query(`SELECT status, count(*)::int AS count FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status ORDER BY count DESC`, [workspaceId]);
        const misc = await tx.query<Record<string, number>>(
          `SELECT (SELECT count(*) FROM scm_maintenance_orders WHERE workspace_id = $1 AND status NOT IN ('completed','cancelled','rejected'))::int AS "openMaintenance",
                  (SELECT count(*) FROM scm_asset_acknowledgements k JOIN scm_asset_assignments s ON s.id = k.assignment_id WHERE s.workspace_id = $1 AND k.status = 'pending')::int AS "pendingAcknowledgements",
                  (SELECT count(*) FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL AND warranty_end BETWEEN CURRENT_DATE AND CURRENT_DATE + 30)::int AS "warrantyExpiring",
                  (SELECT count(*) FROM scm_asset_recoveries WHERE workspace_id = $1 AND status = 'open')::int AS "openRecoveries",
                  (SELECT count(*) FROM scm_asset_incidents WHERE workspace_id = $1 AND status IN ('open','in_progress'))::int AS "openIncidents",
                  (SELECT coalesce(sum(current_value), 0) FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL AND status NOT IN ('disposed','retired'))::float AS "bookValue"`,
          [workspaceId],
        );
        const m = misc[0] ?? {};
        out.assets = { byStatus, ...m, bookValue: cost ? m.bookValue : null };
      }
      if (can(S.licenses)) {
        const lic = await tx.query<Record<string, number>>(
          `SELECT coalesce(sum(total_seats), 0)::int AS seats, (SELECT count(*) FROM scm_license_seats s JOIN scm_software_licenses l ON l.id = s.license_id WHERE l.workspace_id = $1 AND s.status = 'active')::int AS used,
                  count(*) FILTER (WHERE expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 30)::int AS expiring
             FROM scm_software_licenses WHERE workspace_id = $1 AND deleted_at IS NULL`,
          [workspaceId],
        );
        out.licenses = lic[0] ?? {};
      }
      if (can(S.invoices)) {
        const ap = await tx.query<Record<string, number>>(
          `SELECT count(*) FILTER (WHERE status = 'exception')::int AS exceptions, count(*) FILTER (WHERE status = 'pending_approval')::int AS "pendingApproval",
                  coalesce(sum(total - amount_paid) FILTER (WHERE status IN ('approved','partially_paid')), 0)::float AS outstanding,
                  coalesce(sum(total - amount_paid) FILTER (WHERE status IN ('approved','partially_paid') AND due_date < CURRENT_DATE), 0)::float AS overdue
             FROM scm_vendor_invoices WHERE workspace_id = $1 AND kind = 'invoice'`,
          [workspaceId],
        );
        out.payables = ap[0] ?? {};
      }
      if (can(S.budgets)) {
        out.budgets = await tx.query(
          `SELECT id, code, name, allocated::float AS allocated, (reserved + committed + spent)::float AS used,
                  CASE WHEN allocated > 0 THEN round(100 * (reserved + committed + spent) / allocated, 1)::float ELSE 0 END AS "utilizationPct"
             FROM scm_budgets WHERE workspace_id = $1 AND status = 'active' AND deleted_at IS NULL AND CURRENT_DATE BETWEEN period_start AND period_end
            ORDER BY "utilizationPct" DESC LIMIT 6`,
          [workspaceId],
        );
      }
      if (can(S.contracts)) {
        const c = await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM scm_contracts WHERE workspace_id = $1 AND status = 'active' AND deleted_at IS NULL AND coalesce(renewal_date, end_date) <= CURRENT_DATE + 60`,
          [workspaceId],
        );
        out.contracts = { expiringSoon: c[0]?.n ?? 0 };
      }
      return out;
    });
  }
}
