import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Manufacturing (`mfg`): work centers, versioned bills of materials with routings,
 * and production orders. Material issues and finished-goods receipts go through the
 * Supply stock ledger (`source_type = 'mfg_production_order'`), so inventory, costing
 * and valuation stay in one place.
 */
export class Manufacturing1740000020400 implements MigrationInterface {
  name = 'Manufacturing1740000020400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg'))
    `);
    // A workspace with no product rows sees every product; adding one row would hide the rest.
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, 'mfg', 'standard' FROM core_workspaces w
       WHERE EXISTS (SELECT 1 FROM core_workspace_products p WHERE p.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

    await q(`
      CREATE TABLE mfg_work_centers (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        code                text NOT NULL,
        name                text NOT NULL,
        kind                text NOT NULL DEFAULT 'machine',
        warehouse_id        uuid REFERENCES scm_warehouses(id),
        hours_per_day       numeric(8,2) NOT NULL DEFAULT 8,
        cost_per_hour       numeric(18,4) NOT NULL DEFAULT 0,
        efficiency_pct      numeric(6,2) NOT NULL DEFAULT 100,
        description         text,
        is_active           boolean NOT NULL DEFAULT true,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_work_centers_kind_check CHECK (kind IN ('machine','labour','line','cell','subcontract')),
        CONSTRAINT mfg_work_centers_numbers_check CHECK (hours_per_day > 0 AND hours_per_day <= 24 AND cost_per_hour >= 0 AND efficiency_pct > 0 AND efficiency_pct <= 200)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_work_centers_code_idx ON mfg_work_centers (workspace_id, lower(code))`);

    await q(`
      CREATE TABLE mfg_boms (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        version         integer NOT NULL,
        name            text,
        output_qty      numeric(18,4) NOT NULL DEFAULT 1,
        status          text NOT NULL DEFAULT 'draft',
        is_default      boolean NOT NULL DEFAULT false,
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_boms_status_check CHECK (status IN ('draft','active','archived')),
        CONSTRAINT mfg_boms_output_check CHECK (output_qty > 0),
        CONSTRAINT mfg_boms_default_check CHECK (NOT is_default OR status = 'active')
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_boms_version_idx ON mfg_boms (item_id, version)`);
    await q(`CREATE UNIQUE INDEX mfg_boms_number_idx ON mfg_boms (workspace_id, number)`);
    await q(`CREATE UNIQUE INDEX mfg_boms_default_idx ON mfg_boms (item_id) WHERE is_default`);
    await q(`CREATE INDEX mfg_boms_workspace_idx ON mfg_boms (workspace_id, status)`);

    await q(`
      CREATE TABLE mfg_bom_components (
        id            uuid PRIMARY KEY,
        bom_id        uuid NOT NULL REFERENCES mfg_boms(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        line_no       integer NOT NULL,
        item_id       uuid NOT NULL REFERENCES scm_items(id),
        quantity      numeric(18,4) NOT NULL,
        scrap_pct     numeric(6,2) NOT NULL DEFAULT 0,
        notes         text,
        CONSTRAINT mfg_bom_components_qty_check CHECK (quantity > 0 AND scrap_pct >= 0 AND scrap_pct < 100)
      )
    `);
    await q(`CREATE INDEX mfg_bom_components_bom_idx ON mfg_bom_components (bom_id, line_no)`);
    await q(`CREATE INDEX mfg_bom_components_item_idx ON mfg_bom_components (item_id)`);

    await q(`
      CREATE TABLE mfg_bom_operations (
        id                   uuid PRIMARY KEY,
        bom_id               uuid NOT NULL REFERENCES mfg_boms(id) ON DELETE CASCADE,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        seq                  integer NOT NULL,
        name                 text NOT NULL,
        work_center_id       uuid NOT NULL REFERENCES mfg_work_centers(id),
        setup_minutes        numeric(10,2) NOT NULL DEFAULT 0,
        run_minutes          numeric(10,4) NOT NULL DEFAULT 0,
        notes                text,
        CONSTRAINT mfg_bom_operations_minutes_check CHECK (setup_minutes >= 0 AND run_minutes >= 0)
      )
    `);
    await q(`CREATE INDEX mfg_bom_operations_bom_idx ON mfg_bom_operations (bom_id, seq)`);

    await q(`
      CREATE TABLE mfg_production_orders (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        bom_id          uuid NOT NULL REFERENCES mfg_boms(id),
        warehouse_id    uuid NOT NULL REFERENCES scm_warehouses(id),
        quantity        numeric(18,4) NOT NULL,
        produced_qty    numeric(18,4) NOT NULL DEFAULT 0,
        scrapped_qty    numeric(18,4) NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'draft',
        priority        text NOT NULL DEFAULT 'normal',
        origin          text NOT NULL DEFAULT 'manual',
        planned_start   date,
        due_date        date,
        material_cost   numeric(18,2) NOT NULL DEFAULT 0,
        operation_cost  numeric(18,2) NOT NULL DEFAULT 0,
        output_value    numeric(18,2) NOT NULL DEFAULT 0,
        notes           text,
        released_at     timestamptz,
        started_at      timestamptz,
        completed_at    timestamptz,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_orders_status_check CHECK (status IN ('draft','released','in_progress','completed','cancelled')),
        CONSTRAINT mfg_orders_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT mfg_orders_origin_check CHECK (origin IN ('manual','planning')),
        CONSTRAINT mfg_orders_qty_check CHECK (quantity > 0 AND produced_qty >= 0 AND scrapped_qty >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_orders_number_idx ON mfg_production_orders (workspace_id, number)`);
    await q(`CREATE INDEX mfg_orders_status_idx ON mfg_production_orders (workspace_id, status, due_date)`);
    await q(`CREATE INDEX mfg_orders_item_idx ON mfg_production_orders (item_id)`);

    await q(`
      CREATE TABLE mfg_order_materials (
        id            uuid PRIMARY KEY,
        order_id      uuid NOT NULL REFERENCES mfg_production_orders(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        line_no       integer NOT NULL,
        item_id       uuid NOT NULL REFERENCES scm_items(id),
        required_qty  numeric(18,4) NOT NULL,
        issued_qty    numeric(18,4) NOT NULL DEFAULT 0,
        issued_value  numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT mfg_order_materials_qty_check CHECK (required_qty >= 0)
      )
    `);
    await q(`CREATE INDEX mfg_order_materials_order_idx ON mfg_order_materials (order_id, line_no)`);
    await q(`CREATE INDEX mfg_order_materials_item_idx ON mfg_order_materials (item_id)`);

    await q(`
      CREATE TABLE mfg_order_operations (
        id               uuid PRIMARY KEY,
        order_id         uuid NOT NULL REFERENCES mfg_production_orders(id) ON DELETE CASCADE,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        seq              integer NOT NULL,
        name             text NOT NULL,
        work_center_id   uuid NOT NULL REFERENCES mfg_work_centers(id),
        planned_minutes  numeric(12,2) NOT NULL DEFAULT 0,
        actual_minutes   numeric(12,2) NOT NULL DEFAULT 0,
        cost_per_hour    numeric(18,4) NOT NULL DEFAULT 0,
        status           text NOT NULL DEFAULT 'pending',
        started_at       timestamptz,
        finished_at      timestamptz,
        CONSTRAINT mfg_order_operations_status_check CHECK (status IN ('pending','in_progress','done')),
        CONSTRAINT mfg_order_operations_minutes_check CHECK (planned_minutes >= 0 AND actual_minutes >= 0)
      )
    `);
    await q(`CREATE INDEX mfg_order_operations_order_idx ON mfg_order_operations (order_id, seq)`);
    await q(`CREATE INDEX mfg_order_operations_wc_idx ON mfg_order_operations (work_center_id, status)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON mfg_work_centers, mfg_boms, mfg_bom_components, mfg_bom_operations,
            mfg_production_orders, mfg_order_materials, mfg_order_operations TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS mfg_order_operations`);
    await q(`DROP TABLE IF EXISTS mfg_order_materials`);
    await q(`DROP TABLE IF EXISTS mfg_production_orders`);
    await q(`DROP TABLE IF EXISTS mfg_bom_operations`);
    await q(`DROP TABLE IF EXISTS mfg_bom_components`);
    await q(`DROP TABLE IF EXISTS mfg_boms`);
    await q(`DROP TABLE IF EXISTS mfg_work_centers`);
    await q(`DELETE FROM core_workspace_products WHERE product_key = 'mfg'`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm'))
    `);
  }
}
