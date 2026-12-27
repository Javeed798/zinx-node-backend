import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 1: POS and Storefront sell Supply items, move stock, and land on Sales
 * invoices so Finance can post AR, cash, and revenue.
 */
export class CommerceUnify1740000026900 implements MigrationInterface {
  name = 'CommerceUnify1740000026900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE pos_registers ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES scm_warehouses(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES scm_warehouses(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS company_id uuid REFERENCES crm_companies(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS sales_order_id uuid REFERENCES sls_orders(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES crm_invoices(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS payment_id uuid REFERENCES sls_payments(id)`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_token uuid`);
    await q(`ALTER TABLE pos_order_lines ADD COLUMN IF NOT EXISTS item_id uuid REFERENCES scm_items(id)`);

    await q(`ALTER TABLE pos_orders DROP CONSTRAINT IF EXISTS pos_orders_status_check`);
    await q(`ALTER TABLE pos_orders ADD CONSTRAINT pos_orders_status_check CHECK (status IN ('paid','void','awaiting_payment'))`);

    await q(`ALTER TABLE shp_settings ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES scm_warehouses(id)`);
    await q(`ALTER TABLE shp_listings ALTER COLUMN product_id DROP NOT NULL`);
    await q(`ALTER TABLE shp_listings ADD COLUMN IF NOT EXISTS item_id uuid REFERENCES scm_items(id)`);
    await q(`ALTER TABLE shp_listings DROP CONSTRAINT IF EXISTS shp_listings_workspace_id_product_id_key`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS shp_listings_item_idx ON shp_listings (workspace_id, item_id) WHERE item_id IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS shp_listings_product_idx ON shp_listings (workspace_id, product_id) WHERE product_id IS NOT NULL`);

    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS company_id uuid REFERENCES crm_companies(id)`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES scm_warehouses(id)`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS sales_order_id uuid REFERENCES sls_orders(id)`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES crm_invoices(id)`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS pay_token uuid`);
    await q(`ALTER TABLE shp_order_lines ADD COLUMN IF NOT EXISTS item_id uuid REFERENCES scm_items(id)`);

    await q(`
      UPDATE shp_listings l
         SET item_id = i.id
        FROM crm_products p
        JOIN scm_items i ON i.workspace_id = p.workspace_id AND lower(i.sku) = lower(p.sku) AND i.deleted_at IS NULL
       WHERE l.product_id = p.id AND l.item_id IS NULL AND p.sku IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS shp_listings_item_idx`);
    await q(`DROP INDEX IF EXISTS shp_listings_product_idx`);
    await q(`ALTER TABLE shp_order_lines DROP COLUMN IF EXISTS item_id`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS pay_token`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS invoice_id`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS sales_order_id`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS warehouse_id`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS company_id`);
    await q(`ALTER TABLE shp_listings DROP COLUMN IF EXISTS item_id`);
    await q(`ALTER TABLE shp_settings DROP COLUMN IF EXISTS warehouse_id`);
    await q(`ALTER TABLE pos_order_lines DROP COLUMN IF EXISTS item_id`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS pay_token`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS payment_id`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS invoice_id`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS sales_order_id`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS company_id`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS warehouse_id`);
    await q(`ALTER TABLE pos_registers DROP COLUMN IF EXISTS warehouse_id`);
    await q(`ALTER TABLE pos_orders DROP CONSTRAINT IF EXISTS pos_orders_status_check`);
    await q(`ALTER TABLE pos_orders ADD CONSTRAINT pos_orders_status_check CHECK (status IN ('paid','void'))`);
  }
}
