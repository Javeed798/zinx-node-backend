import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Order management: allocation priority for backorders and drop shipping.
 * - `sls_orders.priority` orders who gets scarce stock first (higher wins, then requested date).
 * - `sls_order_lines.fulfillment` = 'drop_ship' lines are bought from a vendor who ships straight to the customer;
 *   they never reserve or issue warehouse stock.
 * - Drop-ship purchase orders point back at the sales order (`scm_purchase_orders.drop_ship_order_id`) and line
 *   (`scm_po_lines.sales_order_line_id`); they cannot be received into a warehouse and are not incoming supply.
 * - A vendor-confirmed drop shipment is an `sls_deliveries` row with `drop_ship = true` and the PO it came from.
 */
export class SalesOrderManagement1740000022800 implements MigrationInterface {
  name = 'SalesOrderManagement1740000022800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE sls_orders ADD COLUMN priority smallint NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_orders ADD CONSTRAINT sls_orders_priority_check CHECK (priority BETWEEN 0 AND 3)`);
    await q(`CREATE INDEX sls_orders_allocation_idx ON sls_orders (workspace_id, priority DESC, requested_date, order_date) WHERE status = 'confirmed'`);

    await q(`ALTER TABLE sls_order_lines ADD COLUMN fulfillment text NOT NULL DEFAULT 'stock'`);
    await q(`ALTER TABLE sls_order_lines ADD COLUMN drop_ship_vendor_id uuid REFERENCES scm_vendors(id)`);
    await q(`ALTER TABLE sls_order_lines ADD CONSTRAINT sls_order_lines_fulfillment_check CHECK (fulfillment IN ('stock','drop_ship'))`);
    await q(`CREATE INDEX sls_order_lines_drop_ship_idx ON sls_order_lines (workspace_id) WHERE fulfillment = 'drop_ship'`);

    await q(`ALTER TABLE scm_purchase_orders ADD COLUMN drop_ship_order_id uuid REFERENCES sls_orders(id)`);
    await q(`CREATE INDEX scm_purchase_orders_drop_ship_idx ON scm_purchase_orders (drop_ship_order_id) WHERE drop_ship_order_id IS NOT NULL`);
    await q(`ALTER TABLE scm_po_lines ADD COLUMN sales_order_line_id uuid REFERENCES sls_order_lines(id)`);
    await q(`CREATE INDEX scm_po_lines_sales_line_idx ON scm_po_lines (sales_order_line_id) WHERE sales_order_line_id IS NOT NULL`);

    await q(`ALTER TABLE sls_deliveries ADD COLUMN drop_ship boolean NOT NULL DEFAULT false`);
    await q(`ALTER TABLE sls_deliveries ADD COLUMN po_id uuid REFERENCES scm_purchase_orders(id)`);
    await q(`ALTER TABLE sls_deliveries ADD CONSTRAINT sls_deliveries_drop_ship_check CHECK (NOT drop_ship OR po_id IS NOT NULL)`);
    await q(`CREATE INDEX sls_deliveries_po_idx ON sls_deliveries (po_id) WHERE po_id IS NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE sls_deliveries DROP CONSTRAINT IF EXISTS sls_deliveries_drop_ship_check`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS po_id`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS drop_ship`);
    await q(`ALTER TABLE scm_po_lines DROP COLUMN IF EXISTS sales_order_line_id`);
    await q(`ALTER TABLE scm_purchase_orders DROP COLUMN IF EXISTS drop_ship_order_id`);
    await q(`ALTER TABLE sls_order_lines DROP CONSTRAINT IF EXISTS sls_order_lines_fulfillment_check`);
    await q(`ALTER TABLE sls_order_lines DROP COLUMN IF EXISTS drop_ship_vendor_id`);
    await q(`ALTER TABLE sls_order_lines DROP COLUMN IF EXISTS fulfillment`);
    await q(`DROP INDEX IF EXISTS sls_orders_allocation_idx`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_priority_check`);
    await q(`ALTER TABLE sls_orders DROP COLUMN IF EXISTS priority`);
  }
}
