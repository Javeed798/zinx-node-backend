import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Second sales commercial wave: ship-to book, customer item numbers, kits,
 * surcharges, rebates, statements inputs, cancel reasons and portal reorders.
 */
export class SalesCommercial1740000026200 implements MigrationInterface {
  name = 'SalesCommercial1740000026200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE sls_orders
        ADD COLUMN IF NOT EXISTS cancel_reason text,
        ADD COLUMN IF NOT EXISTS cancel_note text,
        ADD COLUMN IF NOT EXISTS incoterm text,
        ADD COLUMN IF NOT EXISTS surcharge_id uuid,
        ADD COLUMN IF NOT EXISTS surcharge_amount numeric(18,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS ship_to_id uuid
    `);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_cancel_reason_check`);
    await q(`ALTER TABLE sls_orders ADD CONSTRAINT sls_orders_cancel_reason_check
      CHECK (cancel_reason IS NULL OR cancel_reason IN ('price','lead_time','competitor','customer_request','duplicate','other'))`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_incoterm_check`);
    await q(`ALTER TABLE sls_orders ADD CONSTRAINT sls_orders_incoterm_check
      CHECK (incoterm IS NULL OR incoterm IN ('EXW','FCA','CPT','CIP','DAP','DPU','DDP','FAS','FOB','CFR','CIF'))`);

    await q(`ALTER TABLE sls_order_lines ADD COLUMN IF NOT EXISTS customer_sku text`);

    await q(`
      ALTER TABLE sls_customer_terms
        ADD COLUMN IF NOT EXISTS early_pay_discount_pct numeric(6,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS early_pay_days integer NOT NULL DEFAULT 0
    `);

    await q(`ALTER TABLE sls_desk_settings ADD COLUMN IF NOT EXISTS min_order_amount numeric(18,2) NOT NULL DEFAULT 0`);

    await q(`
      CREATE TABLE sls_ship_tos (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        company_id    uuid NOT NULL REFERENCES crm_companies(id),
        label         text NOT NULL,
        address       text NOT NULL,
        is_default    boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT sls_ship_tos_label_check CHECK (char_length(trim(label)) BETWEEN 1 AND 80)
      )
    `);
    await q(`CREATE INDEX sls_ship_tos_company_idx ON sls_ship_tos (workspace_id, company_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_customer_items (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        company_id     uuid NOT NULL REFERENCES crm_companies(id),
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        customer_sku   text NOT NULL,
        customer_name  text,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_customer_items_sku_check CHECK (char_length(trim(customer_sku)) BETWEEN 1 AND 80)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_customer_items_sku_idx ON sls_customer_items (company_id, lower(customer_sku))`);

    await q(`
      CREATE TABLE sls_kits (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        sku           text NOT NULL,
        name          text NOT NULL,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_kits_sku_idx ON sls_kits (workspace_id, lower(sku)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_kit_lines (
        id          uuid PRIMARY KEY,
        kit_id      uuid NOT NULL REFERENCES sls_kits(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        item_id     uuid NOT NULL REFERENCES scm_items(id),
        quantity    numeric(18,4) NOT NULL,
        unit_price  numeric(18,4) NOT NULL DEFAULT 0,
        CONSTRAINT sls_kit_lines_qty_check CHECK (quantity > 0 AND unit_price >= 0)
      )
    `);

    await q(`
      CREATE TABLE sls_surcharges (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        amount        numeric(18,2) NOT NULL DEFAULT 0,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT sls_surcharges_amount_check CHECK (amount >= 0)
      )
    `);

    await q(`
      CREATE TABLE sls_rebate_programs (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        company_id    uuid REFERENCES crm_companies(id),
        item_id       uuid REFERENCES scm_items(id),
        rate_pct      numeric(6,2) NOT NULL,
        min_revenue   numeric(18,2) NOT NULL DEFAULT 0,
        starts_on     date,
        ends_on       date,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT sls_rebate_programs_rate_check CHECK (rate_pct > 0 AND rate_pct <= 100)
      )
    `);

    await q(`
      CREATE TABLE sls_rebate_accruals (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        program_id      uuid NOT NULL REFERENCES sls_rebate_programs(id),
        company_id      uuid NOT NULL REFERENCES crm_companies(id),
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        revenue         numeric(18,2) NOT NULL,
        amount          numeric(18,2) NOT NULL,
        status          text NOT NULL DEFAULT 'accrued',
        credit_note_id  uuid REFERENCES sls_credit_notes(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        settled_at      timestamptz,
        CONSTRAINT sls_rebate_accruals_status_check CHECK (status IN ('accrued','settled','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_rebate_accruals_period_idx ON sls_rebate_accruals (program_id, company_id, period_start, period_end)`);

    await q(`
      CREATE TABLE sls_reorder_requests (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        company_id    uuid NOT NULL REFERENCES crm_companies(id),
        order_id      uuid NOT NULL REFERENCES sls_orders(id),
        note          text,
        status        text NOT NULL DEFAULT 'open',
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_reorder_requests_status_check CHECK (status IN ('open','accepted','declined'))
      )
    `);

    await q(`
      ALTER TABLE sls_orders
        ADD CONSTRAINT sls_orders_ship_to_fk FOREIGN KEY (ship_to_id) REFERENCES sls_ship_tos(id),
        ADD CONSTRAINT sls_orders_surcharge_fk FOREIGN KEY (surcharge_id) REFERENCES sls_surcharges(id)
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sls_ship_tos, sls_customer_items, sls_kits, sls_kit_lines, sls_surcharges,
            sls_rebate_programs, sls_rebate_accruals, sls_reorder_requests
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_ship_to_fk`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_surcharge_fk`);
    await q(`DROP TABLE IF EXISTS sls_reorder_requests`);
    await q(`DROP TABLE IF EXISTS sls_rebate_accruals`);
    await q(`DROP TABLE IF EXISTS sls_rebate_programs`);
    await q(`DROP TABLE IF EXISTS sls_surcharges`);
    await q(`DROP TABLE IF EXISTS sls_kit_lines`);
    await q(`DROP TABLE IF EXISTS sls_kits`);
    await q(`DROP TABLE IF EXISTS sls_customer_items`);
    await q(`DROP TABLE IF EXISTS sls_ship_tos`);
    await q(`ALTER TABLE sls_desk_settings DROP COLUMN IF EXISTS min_order_amount`);
    await q(`ALTER TABLE sls_customer_terms DROP COLUMN IF EXISTS early_pay_days`);
    await q(`ALTER TABLE sls_customer_terms DROP COLUMN IF EXISTS early_pay_discount_pct`);
    await q(`ALTER TABLE sls_order_lines DROP COLUMN IF EXISTS customer_sku`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_incoterm_check`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_cancel_reason_check`);
    await q(`
      ALTER TABLE sls_orders
        DROP COLUMN IF EXISTS ship_to_id,
        DROP COLUMN IF EXISTS surcharge_amount,
        DROP COLUMN IF EXISTS surcharge_id,
        DROP COLUMN IF EXISTS incoterm,
        DROP COLUMN IF EXISTS cancel_note,
        DROP COLUMN IF EXISTS cancel_reason
    `);
  }
}
