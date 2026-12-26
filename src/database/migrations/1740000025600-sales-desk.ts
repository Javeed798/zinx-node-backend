import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sales desk expansion: contracts, promotions, collections, order controls,
 * shipping methods, territories, milestone billing, standing orders and a
 * customer order portal. Existing order-to-cash tables stay the source of truth.
 */
export class SalesDesk1740000025600 implements MigrationInterface {
  name = 'SalesDesk1740000025600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE sls_orders
        ADD COLUMN IF NOT EXISTS hold_status text NOT NULL DEFAULT 'none',
        ADD COLUMN IF NOT EXISTS hold_reason text,
        ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'not_required',
        ADD COLUMN IF NOT EXISTS approval_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS promotion_id uuid,
        ADD COLUMN IF NOT EXISTS promotion_code text,
        ADD COLUMN IF NOT EXISTS shipping_method_id uuid,
        ADD COLUMN IF NOT EXISTS freight_amount numeric(18,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS promised_date date,
        ADD COLUMN IF NOT EXISTS contract_id uuid,
        ADD COLUMN IF NOT EXISTS standing_order_id uuid
    `);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_hold_check`);
    await q(`ALTER TABLE sls_orders ADD CONSTRAINT sls_orders_hold_check CHECK (hold_status IN ('none','held'))`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_approval_check`);
    await q(`ALTER TABLE sls_orders ADD CONSTRAINT sls_orders_approval_check CHECK (approval_status IN ('not_required','pending','approved','rejected'))`);

    await q(`
      ALTER TABLE sls_deliveries
        ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
        ADD COLUMN IF NOT EXISTS proof_name text,
        ADD COLUMN IF NOT EXISTS shipping_method_id uuid
    `);

    await q(`
      CREATE TABLE sls_desk_settings (
        workspace_id            uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id         uuid NOT NULL REFERENCES core_organizations(id),
        approval_discount_pct   numeric(6,2) NOT NULL DEFAULT 20,
        margin_floor_pct        numeric(6,2) NOT NULL DEFAULT 10,
        dunning_days            integer[] NOT NULL DEFAULT ARRAY[7, 21, 45],
        portal_enabled          boolean NOT NULL DEFAULT true,
        updated_by              uuid REFERENCES core_users(id),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_desk_settings_discount_check CHECK (approval_discount_pct BETWEEN 0 AND 100),
        CONSTRAINT sls_desk_settings_margin_check CHECK (margin_floor_pct BETWEEN 0 AND 100)
      )
    `);

    await q(`
      CREATE TABLE sls_contracts (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        company_id       uuid NOT NULL REFERENCES crm_companies(id),
        name             text NOT NULL,
        status           text NOT NULL DEFAULT 'draft',
        starts_on        date NOT NULL,
        ends_on          date,
        currency         text NOT NULL,
        notes            text,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT sls_contracts_status_check CHECK (status IN ('draft','active','expired','closed')),
        CONSTRAINT sls_contracts_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_contracts_number_idx ON sls_contracts (workspace_id, number)`);
    await q(`CREATE INDEX sls_contracts_company_idx ON sls_contracts (workspace_id, company_id, status) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_contract_lines (
        id             uuid PRIMARY KEY,
        contract_id    uuid NOT NULL REFERENCES sls_contracts(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        quantity       numeric(18,4) NOT NULL,
        released_qty   numeric(18,4) NOT NULL DEFAULT 0,
        unit_price     numeric(18,4) NOT NULL,
        discount_pct   numeric(6,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_contract_lines_qty_check CHECK (quantity > 0 AND released_qty >= 0 AND released_qty <= quantity),
        CONSTRAINT sls_contract_lines_price_check CHECK (unit_price >= 0 AND discount_pct BETWEEN 0 AND 100)
      )
    `);
    await q(`CREATE INDEX sls_contract_lines_contract_idx ON sls_contract_lines (contract_id)`);

    await q(`
      CREATE TABLE sls_promotions (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        code             text NOT NULL,
        kind             text NOT NULL,
        value            numeric(18,4) NOT NULL DEFAULT 0,
        min_qty          numeric(18,4) NOT NULL DEFAULT 0,
        min_amount       numeric(18,2) NOT NULL DEFAULT 0,
        item_id          uuid REFERENCES scm_items(id),
        starts_on        date,
        ends_on          date,
        is_active        boolean NOT NULL DEFAULT true,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT sls_promotions_kind_check CHECK (kind IN ('percent','amount','bogo')),
        CONSTRAINT sls_promotions_value_check CHECK (value >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_promotions_code_idx ON sls_promotions (workspace_id, lower(code)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_collection_cases (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        invoice_id       uuid NOT NULL REFERENCES crm_invoices(id),
        company_id       uuid REFERENCES crm_companies(id),
        stage            text NOT NULL DEFAULT 'reminder',
        status           text NOT NULL DEFAULT 'open',
        promised_on      date,
        promised_amount  numeric(18,2),
        next_action      text,
        owner_user_id    uuid REFERENCES core_users(id),
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        closed_at        timestamptz,
        CONSTRAINT sls_collection_cases_stage_check CHECK (stage IN ('reminder','notice','final','legal','closed')),
        CONSTRAINT sls_collection_cases_status_check CHECK (status IN ('open','promised','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_collection_cases_open_idx ON sls_collection_cases (invoice_id) WHERE status <> 'closed'`);
    await q(`CREATE INDEX sls_collection_cases_ws_idx ON sls_collection_cases (workspace_id, status, stage)`);

    await q(`
      CREATE TABLE sls_collection_events (
        id            uuid PRIMARY KEY,
        case_id       uuid NOT NULL REFERENCES sls_collection_cases(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        kind          text NOT NULL,
        note          text,
        actor_user_id uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX sls_collection_events_case_idx ON sls_collection_events (case_id, created_at)`);

    await q(`
      CREATE TABLE sls_shipping_methods (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        carrier       text,
        transit_days  integer NOT NULL DEFAULT 3,
        rate          numeric(18,2) NOT NULL DEFAULT 0,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT sls_shipping_methods_days_check CHECK (transit_days BETWEEN 0 AND 90),
        CONSTRAINT sls_shipping_methods_rate_check CHECK (rate >= 0)
      )
    `);

    await q(`
      CREATE TABLE sls_territories (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        name           text NOT NULL,
        region         text,
        owner_user_id  uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        deleted_at     timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_territories_name_idx ON sls_territories (workspace_id, lower(name)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sls_territory_customers (
        territory_id  uuid NOT NULL REFERENCES sls_territories(id) ON DELETE CASCADE,
        company_id    uuid NOT NULL REFERENCES crm_companies(id),
        PRIMARY KEY (territory_id, company_id)
      )
    `);

    await q(`
      CREATE TABLE sls_billing_schedules (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        order_id      uuid NOT NULL REFERENCES sls_orders(id) ON DELETE CASCADE,
        name          text NOT NULL,
        percent       numeric(6,2) NOT NULL,
        due_on        date,
        status        text NOT NULL DEFAULT 'planned',
        invoice_id    uuid REFERENCES crm_invoices(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_billing_schedules_pct_check CHECK (percent > 0 AND percent <= 100),
        CONSTRAINT sls_billing_schedules_status_check CHECK (status IN ('planned','ready','invoiced','cancelled'))
      )
    `);
    await q(`CREATE INDEX sls_billing_schedules_order_idx ON sls_billing_schedules (order_id, status)`);

    await q(`
      CREATE TABLE sls_standing_orders (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        company_id       uuid NOT NULL REFERENCES crm_companies(id),
        warehouse_id     uuid NOT NULL REFERENCES scm_warehouses(id),
        name             text NOT NULL,
        cadence          text NOT NULL DEFAULT 'monthly',
        next_run_on      date NOT NULL,
        status           text NOT NULL DEFAULT 'active',
        last_order_id    uuid REFERENCES sls_orders(id),
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT sls_standing_orders_cadence_check CHECK (cadence IN ('weekly','biweekly','monthly')),
        CONSTRAINT sls_standing_orders_status_check CHECK (status IN ('active','paused','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_standing_orders_number_idx ON sls_standing_orders (workspace_id, number)`);

    await q(`
      CREATE TABLE sls_standing_order_lines (
        id                 uuid PRIMARY KEY,
        standing_order_id  uuid NOT NULL REFERENCES sls_standing_orders(id) ON DELETE CASCADE,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        item_id            uuid NOT NULL REFERENCES scm_items(id),
        quantity           numeric(18,4) NOT NULL,
        unit_price         numeric(18,4) NOT NULL,
        discount_pct       numeric(6,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_standing_order_lines_qty_check CHECK (quantity > 0 AND unit_price >= 0)
      )
    `);

    await q(`
      CREATE TABLE sls_portal_links (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        company_id    uuid NOT NULL REFERENCES crm_companies(id),
        token_hash    text NOT NULL,
        expires_at    timestamptz NOT NULL,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at    timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_portal_links_hash_idx ON sls_portal_links (token_hash)`);
    await q(`CREATE INDEX sls_portal_links_company_idx ON sls_portal_links (workspace_id, company_id)`);

    await q(`
      ALTER TABLE sls_orders
        ADD CONSTRAINT sls_orders_contract_fk FOREIGN KEY (contract_id) REFERENCES sls_contracts(id),
        ADD CONSTRAINT sls_orders_standing_fk FOREIGN KEY (standing_order_id) REFERENCES sls_standing_orders(id),
        ADD CONSTRAINT sls_orders_promotion_fk FOREIGN KEY (promotion_id) REFERENCES sls_promotions(id),
        ADD CONSTRAINT sls_orders_shipping_fk FOREIGN KEY (shipping_method_id) REFERENCES sls_shipping_methods(id)
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sls_desk_settings, sls_contracts, sls_contract_lines, sls_promotions,
            sls_collection_cases, sls_collection_events, sls_shipping_methods,
            sls_territories, sls_territory_customers, sls_billing_schedules,
            sls_standing_orders, sls_standing_order_lines, sls_portal_links
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_contract_fk`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_standing_fk`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_promotion_fk`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_shipping_fk`);
    await q(`DROP TABLE IF EXISTS sls_portal_links`);
    await q(`DROP TABLE IF EXISTS sls_standing_order_lines`);
    await q(`DROP TABLE IF EXISTS sls_standing_orders`);
    await q(`DROP TABLE IF EXISTS sls_billing_schedules`);
    await q(`DROP TABLE IF EXISTS sls_territory_customers`);
    await q(`DROP TABLE IF EXISTS sls_territories`);
    await q(`DROP TABLE IF EXISTS sls_shipping_methods`);
    await q(`DROP TABLE IF EXISTS sls_collection_events`);
    await q(`DROP TABLE IF EXISTS sls_collection_cases`);
    await q(`DROP TABLE IF EXISTS sls_promotions`);
    await q(`DROP TABLE IF EXISTS sls_contract_lines`);
    await q(`DROP TABLE IF EXISTS sls_contracts`);
    await q(`DROP TABLE IF EXISTS sls_desk_settings`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS shipping_method_id`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS proof_name`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS delivered_at`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_approval_check`);
    await q(`ALTER TABLE sls_orders DROP CONSTRAINT IF EXISTS sls_orders_hold_check`);
    await q(`
      ALTER TABLE sls_orders
        DROP COLUMN IF EXISTS standing_order_id,
        DROP COLUMN IF EXISTS contract_id,
        DROP COLUMN IF EXISTS promised_date,
        DROP COLUMN IF EXISTS freight_amount,
        DROP COLUMN IF EXISTS shipping_method_id,
        DROP COLUMN IF EXISTS promotion_code,
        DROP COLUMN IF EXISTS promotion_id,
        DROP COLUMN IF EXISTS approval_reasons,
        DROP COLUMN IF EXISTS approval_status,
        DROP COLUMN IF EXISTS hold_reason,
        DROP COLUMN IF EXISTS hold_status
    `);
  }
}
