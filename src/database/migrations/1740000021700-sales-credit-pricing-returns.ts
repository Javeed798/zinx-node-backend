import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sales: customer credit control, price lists, customer returns and credit notes.
 * - `sls_customer_terms`: per-account credit limit / hold, default terms and price list.
 * - `sls_price_lists` + items: customer- or default pricing with quantity breaks.
 * - `sls_returns` + lines: goods coming back against a sales order, optionally restocked.
 * - `sls_credit_notes` + lines: reduce what a customer owes; applied to open invoices as
 *   `sls_payments` rows with method `credit_note` (not cash, so Finance skips them).
 */
export class SalesCreditPricingReturns1740000021700 implements MigrationInterface {
  name = 'SalesCreditPricingReturns1740000021700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE sls_price_lists (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        description      text,
        is_default       boolean NOT NULL DEFAULT false,
        is_active        boolean NOT NULL DEFAULT true,
        valid_from       date,
        valid_to         date,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT sls_price_lists_dates_check CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_price_lists_name_idx ON sls_price_lists (workspace_id, lower(name)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX sls_price_lists_default_idx ON sls_price_lists (workspace_id) WHERE is_default AND deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_price_list_items (
        id             uuid PRIMARY KEY,
        price_list_id  uuid NOT NULL REFERENCES sls_price_lists(id) ON DELETE CASCADE,
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        min_qty        numeric(18,4) NOT NULL DEFAULT 1,
        unit_price     numeric(18,4) NOT NULL,
        discount_pct   numeric(6,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_price_list_items_check CHECK (min_qty > 0 AND unit_price >= 0 AND discount_pct BETWEEN 0 AND 100)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_price_list_items_tier_idx ON sls_price_list_items (price_list_id, item_id, min_qty)`);
    await q(`CREATE INDEX sls_price_list_items_item_idx ON sls_price_list_items (item_id)`);

    await q(`
      CREATE TABLE sls_customer_terms (
        company_id          uuid PRIMARY KEY REFERENCES crm_companies(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        credit_limit        numeric(18,2),
        credit_hold         boolean NOT NULL DEFAULT false,
        hold_reason         text,
        payment_terms_days  integer,
        price_list_id       uuid REFERENCES sls_price_lists(id),
        notes               text,
        updated_by          uuid REFERENCES core_users(id),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_customer_terms_limit_check CHECK (credit_limit IS NULL OR credit_limit >= 0),
        CONSTRAINT sls_customer_terms_days_check CHECK (payment_terms_days IS NULL OR payment_terms_days BETWEEN 0 AND 365)
      )
    `);
    await q(`CREATE INDEX sls_customer_terms_workspace_idx ON sls_customer_terms (workspace_id)`);

    await q(`
      CREATE TABLE sls_returns (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        order_id         uuid NOT NULL REFERENCES sls_orders(id),
        company_id       uuid NOT NULL REFERENCES crm_companies(id),
        warehouse_id     uuid NOT NULL REFERENCES scm_warehouses(id),
        status           text NOT NULL DEFAULT 'draft',
        reason           text NOT NULL DEFAULT 'other',
        notes            text,
        currency         text NOT NULL,
        subtotal         numeric(18,2) NOT NULL DEFAULT 0,
        tax_total        numeric(18,2) NOT NULL DEFAULT 0,
        total            numeric(18,2) NOT NULL DEFAULT 0,
        restock_value    numeric(18,2) NOT NULL DEFAULT 0,
        received_at      timestamptz,
        received_by      uuid REFERENCES core_users(id),
        cancelled_at     timestamptz,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_returns_status_check CHECK (status IN ('draft','received','credited','cancelled')),
        CONSTRAINT sls_returns_reason_check CHECK (reason IN ('damaged','defective','wrong_item','not_needed','late','other'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_returns_number_idx ON sls_returns (workspace_id, number)`);
    await q(`CREATE INDEX sls_returns_order_idx ON sls_returns (order_id)`);
    await q(`CREATE INDEX sls_returns_status_idx ON sls_returns (workspace_id, status, created_at)`);

    await q(`
      CREATE TABLE sls_return_lines (
        id             uuid PRIMARY KEY,
        return_id      uuid NOT NULL REFERENCES sls_returns(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        order_line_id  uuid NOT NULL REFERENCES sls_order_lines(id),
        item_id        uuid REFERENCES scm_items(id),
        description    text NOT NULL,
        quantity       numeric(18,4) NOT NULL,
        restock        boolean NOT NULL DEFAULT true,
        unit_price     numeric(18,4) NOT NULL DEFAULT 0,
        discount_pct   numeric(6,2) NOT NULL DEFAULT 0,
        tax_rate       numeric(6,3) NOT NULL DEFAULT 0,
        net_amount     numeric(18,2) NOT NULL DEFAULT 0,
        tax_amount     numeric(18,2) NOT NULL DEFAULT 0,
        unit_cost      numeric(18,4) NOT NULL DEFAULT 0,
        value          numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_return_lines_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE INDEX sls_return_lines_return_idx ON sls_return_lines (return_id)`);
    await q(`CREATE INDEX sls_return_lines_order_line_idx ON sls_return_lines (order_line_id)`);

    await q(`
      CREATE TABLE sls_credit_notes (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        company_id       uuid NOT NULL REFERENCES crm_companies(id),
        return_id        uuid REFERENCES sls_returns(id),
        invoice_id       uuid REFERENCES crm_invoices(id),
        currency         text NOT NULL,
        subtotal         numeric(18,2) NOT NULL DEFAULT 0,
        tax_total        numeric(18,2) NOT NULL DEFAULT 0,
        total            numeric(18,2) NOT NULL,
        amount_applied   numeric(18,2) NOT NULL DEFAULT 0,
        status           text NOT NULL DEFAULT 'issued',
        reason           text,
        issued_on        date NOT NULL DEFAULT current_date,
        notes            text,
        voided_at        timestamptz,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_credit_notes_total_check CHECK (total > 0 AND amount_applied >= 0 AND amount_applied <= total),
        CONSTRAINT sls_credit_notes_status_check CHECK (status IN ('issued','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_credit_notes_number_idx ON sls_credit_notes (workspace_id, number)`);
    await q(`CREATE INDEX sls_credit_notes_company_idx ON sls_credit_notes (company_id, status)`);
    await q(`CREATE UNIQUE INDEX sls_credit_notes_return_idx ON sls_credit_notes (return_id) WHERE return_id IS NOT NULL AND status = 'issued'`);

    await q(`
      CREATE TABLE sls_credit_note_lines (
        id              uuid PRIMARY KEY,
        credit_note_id  uuid NOT NULL REFERENCES sls_credit_notes(id) ON DELETE CASCADE,
        line_no         integer NOT NULL,
        item_id         uuid REFERENCES scm_items(id),
        description     text NOT NULL,
        quantity        numeric(18,4) NOT NULL DEFAULT 1,
        unit_price      numeric(18,4) NOT NULL,
        tax_rate        numeric(6,3) NOT NULL DEFAULT 0,
        net_amount      numeric(18,2) NOT NULL,
        tax_amount      numeric(18,2) NOT NULL DEFAULT 0
      )
    `);
    await q(`CREATE INDEX sls_credit_note_lines_note_idx ON sls_credit_note_lines (credit_note_id, line_no)`);

    await q(`ALTER TABLE sls_payments DROP CONSTRAINT IF EXISTS sls_payments_method_check`);
    await q(`ALTER TABLE sls_payments ADD CONSTRAINT sls_payments_method_check
               CHECK (method IN ('bank_transfer','upi','card','cash','cheque','other','credit_note'))`);
    await q(`ALTER TABLE sls_payments ADD COLUMN credit_note_id uuid REFERENCES sls_credit_notes(id)`);
    await q(`CREATE INDEX sls_payments_credit_note_idx ON sls_payments (credit_note_id) WHERE credit_note_id IS NOT NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON sls_price_lists, sls_price_list_items, sls_customer_terms, sls_returns,
            sls_return_lines, sls_credit_notes, sls_credit_note_lines TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DELETE FROM sls_payments WHERE method = 'credit_note'`);
    await q(`ALTER TABLE sls_payments DROP COLUMN IF EXISTS credit_note_id`);
    await q(`ALTER TABLE sls_payments DROP CONSTRAINT IF EXISTS sls_payments_method_check`);
    await q(`ALTER TABLE sls_payments ADD CONSTRAINT sls_payments_method_check
               CHECK (method IN ('bank_transfer','upi','card','cash','cheque','other'))`);
    await q(`DROP TABLE IF EXISTS sls_credit_note_lines`);
    await q(`DROP TABLE IF EXISTS sls_credit_notes`);
    await q(`DROP TABLE IF EXISTS sls_return_lines`);
    await q(`DROP TABLE IF EXISTS sls_returns`);
    await q(`DROP TABLE IF EXISTS sls_customer_terms`);
    await q(`DROP TABLE IF EXISTS sls_price_list_items`);
    await q(`DROP TABLE IF EXISTS sls_price_lists`);
  }
}
