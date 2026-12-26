import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sales (`sls`): order-to-cash. Sales orders sell Supply items to CRM companies, reserve
 * stock on confirmation, ship through delivery notes that post to the Supply stock ledger,
 * bill as CRM invoices (now with lines, tax and amount paid) and collect customer receipts
 * that Finance posts to the general ledger.
 */
export class Sales1740000020600 implements MigrationInterface {
  name = 'Sales1740000020600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls'))
    `);
    // A workspace with no product rows sees every product; adding one row would hide the rest.
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, 'sls', 'standard' FROM core_workspaces w
       WHERE EXISTS (SELECT 1 FROM core_workspace_products p WHERE p.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

    await q(`ALTER TABLE scm_reservations DROP CONSTRAINT IF EXISTS scm_reservations_source_check`);
    await q(`
      ALTER TABLE scm_reservations ADD CONSTRAINT scm_reservations_source_check CHECK (source_type IN
        ('requisition','employee_request','project','department','work_order','transfer','issue','manual','sales_order'))
    `);

    await q(`
      CREATE TABLE sls_orders (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        company_id          uuid NOT NULL REFERENCES crm_companies(id),
        contact_id          uuid REFERENCES crm_contacts(id),
        quote_id            uuid REFERENCES crm_quotes(id),
        deal_id             uuid REFERENCES crm_deals(id),
        warehouse_id        uuid NOT NULL REFERENCES scm_warehouses(id),
        customer_po         text,
        order_date          date NOT NULL DEFAULT current_date,
        requested_date      date,
        payment_terms_days  integer NOT NULL DEFAULT 30,
        currency            text NOT NULL,
        status              text NOT NULL DEFAULT 'draft',
        subtotal            numeric(18,2) NOT NULL DEFAULT 0,
        discount_total      numeric(18,2) NOT NULL DEFAULT 0,
        tax_total           numeric(18,2) NOT NULL DEFAULT 0,
        total               numeric(18,2) NOT NULL DEFAULT 0,
        ship_to             text,
        bill_to             text,
        notes               text,
        closed_short        boolean NOT NULL DEFAULT false,
        owner_user_id       uuid REFERENCES core_users(id),
        confirmed_at        timestamptz,
        completed_at        timestamptz,
        cancelled_at        timestamptz,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_orders_status_check CHECK (status IN ('draft','confirmed','completed','cancelled')),
        CONSTRAINT sls_orders_terms_check CHECK (payment_terms_days BETWEEN 0 AND 365)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_orders_number_idx ON sls_orders (workspace_id, number)`);
    await q(`CREATE INDEX sls_orders_status_idx ON sls_orders (workspace_id, status, requested_date)`);
    await q(`CREATE INDEX sls_orders_company_idx ON sls_orders (company_id)`);
    await q(`CREATE INDEX sls_orders_quote_idx ON sls_orders (quote_id) WHERE quote_id IS NOT NULL`);

    await q(`
      CREATE TABLE sls_order_lines (
        id             uuid PRIMARY KEY,
        order_id       uuid NOT NULL REFERENCES sls_orders(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        line_no        integer NOT NULL,
        item_id        uuid REFERENCES scm_items(id),
        description    text NOT NULL,
        quantity       numeric(18,4) NOT NULL,
        unit_price     numeric(18,4) NOT NULL DEFAULT 0,
        discount_pct   numeric(6,2) NOT NULL DEFAULT 0,
        tax_rate       numeric(6,3) NOT NULL DEFAULT 0,
        net_amount     numeric(18,2) NOT NULL DEFAULT 0,
        tax_amount     numeric(18,2) NOT NULL DEFAULT 0,
        delivered_qty  numeric(18,4) NOT NULL DEFAULT 0,
        cogs_value     numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_order_lines_qty_check CHECK (quantity > 0 AND delivered_qty >= 0 AND unit_price >= 0),
        CONSTRAINT sls_order_lines_pct_check CHECK (discount_pct >= 0 AND discount_pct <= 100 AND tax_rate >= 0 AND tax_rate <= 100)
      )
    `);
    await q(`CREATE INDEX sls_order_lines_order_idx ON sls_order_lines (order_id, line_no)`);
    await q(`CREATE INDEX sls_order_lines_item_idx ON sls_order_lines (item_id)`);

    await q(`
      CREATE TABLE sls_deliveries (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        order_id         uuid NOT NULL REFERENCES sls_orders(id),
        warehouse_id     uuid NOT NULL REFERENCES scm_warehouses(id),
        status           text NOT NULL DEFAULT 'draft',
        ship_date        date,
        carrier          text,
        tracking_no      text,
        notes            text,
        cogs_value       numeric(18,2) NOT NULL DEFAULT 0,
        currency         text NOT NULL,
        shipped_at       timestamptz,
        shipped_by       uuid REFERENCES core_users(id),
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_deliveries_status_check CHECK (status IN ('draft','shipped','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_deliveries_number_idx ON sls_deliveries (workspace_id, number)`);
    await q(`CREATE INDEX sls_deliveries_order_idx ON sls_deliveries (order_id)`);
    await q(`CREATE INDEX sls_deliveries_status_idx ON sls_deliveries (workspace_id, status, ship_date)`);

    await q(`
      CREATE TABLE sls_delivery_lines (
        id             uuid PRIMARY KEY,
        delivery_id    uuid NOT NULL REFERENCES sls_deliveries(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        order_line_id  uuid NOT NULL REFERENCES sls_order_lines(id),
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        quantity       numeric(18,4) NOT NULL,
        unit_cost      numeric(18,4) NOT NULL DEFAULT 0,
        value          numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_delivery_lines_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE INDEX sls_delivery_lines_delivery_idx ON sls_delivery_lines (delivery_id)`);
    await q(`CREATE INDEX sls_delivery_lines_line_idx ON sls_delivery_lines (order_line_id)`);

    await q(`ALTER TABLE crm_invoices ADD COLUMN sales_order_id uuid REFERENCES sls_orders(id)`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN subtotal numeric(18,2)`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN tax_total numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN amount_paid numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN issued_on date`);
    await q(`CREATE INDEX crm_invoices_sales_order_idx ON crm_invoices (sales_order_id) WHERE sales_order_id IS NOT NULL`);

    await q(`
      CREATE TABLE sls_invoice_lines (
        id             uuid PRIMARY KEY,
        invoice_id     uuid NOT NULL REFERENCES crm_invoices(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        line_no        integer NOT NULL,
        order_line_id  uuid REFERENCES sls_order_lines(id),
        item_id        uuid REFERENCES scm_items(id),
        description    text NOT NULL,
        quantity       numeric(18,4) NOT NULL,
        unit_price     numeric(18,4) NOT NULL DEFAULT 0,
        discount_pct   numeric(6,2) NOT NULL DEFAULT 0,
        tax_rate       numeric(6,3) NOT NULL DEFAULT 0,
        net_amount     numeric(18,2) NOT NULL DEFAULT 0,
        tax_amount     numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_invoice_lines_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE INDEX sls_invoice_lines_invoice_idx ON sls_invoice_lines (invoice_id, line_no)`);
    await q(`CREATE INDEX sls_invoice_lines_order_line_idx ON sls_invoice_lines (order_line_id)`);

    await q(`
      CREATE TABLE sls_payments (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        company_id       uuid REFERENCES crm_companies(id),
        invoice_id       uuid NOT NULL REFERENCES crm_invoices(id),
        amount           numeric(18,2) NOT NULL,
        currency         text NOT NULL,
        method           text NOT NULL DEFAULT 'bank_transfer',
        reference        text,
        received_on      date NOT NULL DEFAULT current_date,
        status           text NOT NULL DEFAULT 'recorded',
        notes            text,
        reversed_at      timestamptz,
        reversed_by      uuid REFERENCES core_users(id),
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_payments_amount_check CHECK (amount > 0),
        CONSTRAINT sls_payments_status_check CHECK (status IN ('recorded','reversed')),
        CONSTRAINT sls_payments_method_check CHECK (method IN ('bank_transfer','upi','card','cash','cheque','other'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_payments_number_idx ON sls_payments (workspace_id, number)`);
    await q(`CREATE INDEX sls_payments_invoice_idx ON sls_payments (invoice_id)`);
    await q(`CREATE INDEX sls_payments_received_idx ON sls_payments (workspace_id, received_on)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON sls_orders, sls_order_lines, sls_deliveries, sls_delivery_lines,
            sls_invoice_lines, sls_payments TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS sls_payments`);
    await q(`DROP TABLE IF EXISTS sls_invoice_lines`);
    await q(`DROP INDEX IF EXISTS crm_invoices_sales_order_idx`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS issued_on, DROP COLUMN IF EXISTS amount_paid,
             DROP COLUMN IF EXISTS tax_total, DROP COLUMN IF EXISTS subtotal, DROP COLUMN IF EXISTS sales_order_id`);
    await q(`DROP TABLE IF EXISTS sls_delivery_lines`);
    await q(`DROP TABLE IF EXISTS sls_deliveries`);
    await q(`DROP TABLE IF EXISTS sls_order_lines`);
    await q(`DROP TABLE IF EXISTS sls_orders`);
    await q(`DELETE FROM scm_reservations WHERE source_type = 'sales_order'`);
    await q(`ALTER TABLE scm_reservations DROP CONSTRAINT IF EXISTS scm_reservations_source_check`);
    await q(`
      ALTER TABLE scm_reservations ADD CONSTRAINT scm_reservations_source_check CHECK (source_type IN
        ('requisition','employee_request','project','department','work_order','transfer','issue','manual'))
    `);
    await q(`DELETE FROM core_workspace_products WHERE product_key = 'sls'`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg'))
    `);
  }
}
