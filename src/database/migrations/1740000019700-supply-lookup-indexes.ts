import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Supply Chain lookup indexes. Document line tables are always read by their parent document
 * (and the batched services read them with `= ANY(...)`), schedulers scan by due date, and list
 * screens filter by workspace. Without these, each of those is a sequential scan.
 */
const INDEXES: readonly [name: string, definition: string][] = [
  // Line → parent document.
  ['scm_stock_issue_lines_issue_idx', 'scm_stock_issue_lines (issue_id)'],
  ['scm_stock_issue_lines_reservation_idx', 'scm_stock_issue_lines (reservation_id) WHERE reservation_id IS NOT NULL'],
  ['scm_stock_adjustment_lines_adj_idx', 'scm_stock_adjustment_lines (adjustment_id)'],
  ['scm_stock_transfer_lines_transfer_idx', 'scm_stock_transfer_lines (transfer_id)'],
  ['scm_return_lines_return_idx', 'scm_return_lines (return_id)'],
  ['scm_return_lines_grn_line_idx', 'scm_return_lines (grn_line_id) WHERE grn_line_id IS NOT NULL'],
  ['scm_inspection_lines_inspection_idx', 'scm_inspection_lines (inspection_id)'],
  ['scm_inspection_lines_grn_line_idx', 'scm_inspection_lines (grn_line_id)'],
  ['scm_invoice_lines_invoice_idx', 'scm_invoice_lines (invoice_id)'],
  ['scm_invoice_matches_po_line_idx', 'scm_invoice_matches (po_line_id) WHERE po_line_id IS NOT NULL'],
  ['scm_maintenance_parts_order_idx', 'scm_maintenance_parts (order_id)'],
  ['scm_asset_recovery_lines_recovery_idx', 'scm_asset_recovery_lines (recovery_id)'],
  ['scm_asset_recovery_lines_assignment_idx', 'scm_asset_recovery_lines (assignment_id) WHERE assignment_id IS NOT NULL'],
  ['scm_item_variants_item_idx', 'scm_item_variants (item_id)'],
  ['scm_quotation_lines_rfq_line_idx', 'scm_quotation_lines (rfq_line_id)'],
  ['scm_uom_conversions_item_idx', 'scm_uom_conversions (item_id) WHERE item_id IS NOT NULL'],

  // Cross-document lineage used by over-ordering guards, returns and credit notes.
  ['scm_po_lines_req_line_idx', 'scm_po_lines (requisition_line_id) WHERE requisition_line_id IS NOT NULL'],
  ['scm_rfq_lines_req_line_idx', 'scm_rfq_lines (requisition_line_id) WHERE requisition_line_id IS NOT NULL'],
  ['scm_purchase_returns_po_idx', 'scm_purchase_returns (po_id) WHERE po_id IS NOT NULL'],
  ['scm_purchase_returns_grn_idx', 'scm_purchase_returns (grn_id) WHERE grn_id IS NOT NULL'],
  ['scm_vendor_invoices_original_idx', 'scm_vendor_invoices (original_invoice_id) WHERE original_invoice_id IS NOT NULL'],
  ['scm_requisitions_parent_idx', 'scm_requisitions (parent_requisition_id) WHERE parent_requisition_id IS NOT NULL'],

  // Scheduler scans.
  ['scm_requisitions_recurrence_idx', 'scm_requisitions (next_recurrence_on) WHERE recurrence_days IS NOT NULL AND deleted_at IS NULL'],
  ['scm_maintenance_orders_plan_idx', 'scm_maintenance_orders (plan_id, status) WHERE plan_id IS NOT NULL'],
  ['scm_asset_ack_pending_idx', 'scm_asset_acknowledgements (workspace_id, created_at) WHERE status = \'pending\''],

  // Vendor 360 and asset history screens.
  ['scm_contracts_vendor_idx', 'scm_contracts (vendor_id) WHERE vendor_id IS NOT NULL'],
  ['scm_quotations_vendor_idx', 'scm_quotations (vendor_id)'],
  ['scm_payments_vendor_idx', 'scm_payments (vendor_id)'],
  ['scm_goods_receipts_vendor_idx', 'scm_goods_receipts (vendor_id)'],
  ['scm_asset_incidents_asset_idx', 'scm_asset_incidents (asset_id, created_at DESC)'],
  ['scm_license_seats_by_employee_idx', 'scm_license_seats (employee_id) WHERE status = \'active\' AND employee_id IS NOT NULL'],
  ['scm_license_seats_by_asset_idx', 'scm_license_seats (asset_id) WHERE status = \'active\' AND asset_id IS NOT NULL'],

  // Workspace list screens.
  ['scm_stock_counts_ws_idx', 'scm_stock_counts (workspace_id, status, created_at DESC)'],
  ['scm_inspections_ws_idx', 'scm_inspections (workspace_id, status, created_at DESC)'],
  ['scm_asset_audits_ws_idx', 'scm_asset_audits (workspace_id, started_at DESC)'],
  ['scm_payments_ws_idx', 'scm_payments (workspace_id, created_at DESC)'],
];

export class SupplyLookupIndexes1740000019700 implements MigrationInterface {
  name = 'SupplyLookupIndexes1740000019700';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const [name, definition] of INDEXES) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const [name] of [...INDEXES].reverse()) {
      await queryRunner.query(`DROP INDEX IF EXISTS ${name}`);
    }
  }
}
