import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Manufacturing operations and inventory control.
 *
 * Manufacturing: shop-floor time logs and downtime (with configurable reason codes),
 * operation scheduling fields and work-center calendars, quality (inspection plans,
 * checks, non-conformance reports with actions), engineering change orders over BOM
 * versions, and subcontracted operations.
 *
 * Inventory: putaway rules, ABC cycle-count programs, internal min/max replenishment
 * between warehouses, and kits (assemble / disassemble without a production order).
 *
 * Every stock effect still posts through `scm_stock_ledger`; nothing here stores quantities
 * that the ledger does not already own.
 */
export class ManufacturingOpsInventoryControl1740000020800 implements MigrationInterface {
  name = 'ManufacturingOpsInventoryControl1740000020800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // ---- work-center calendar and operation schedule
    await q(`ALTER TABLE mfg_work_centers ADD COLUMN IF NOT EXISTS working_days smallint[] NOT NULL DEFAULT '{1,2,3,4,5}'`);
    await q(`ALTER TABLE mfg_work_centers ADD COLUMN IF NOT EXISTS shift_start time NOT NULL DEFAULT '08:00'`);
    await q(`ALTER TABLE mfg_order_operations ADD COLUMN IF NOT EXISTS scheduled_start timestamptz`);
    await q(`ALTER TABLE mfg_order_operations ADD COLUMN IF NOT EXISTS scheduled_end timestamptz`);
    await q(`ALTER TABLE mfg_order_operations ADD COLUMN IF NOT EXISTS good_qty numeric(18,4) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE mfg_order_operations ADD COLUMN IF NOT EXISTS scrap_qty numeric(18,4) NOT NULL DEFAULT 0`);
    await q(`CREATE INDEX IF NOT EXISTS mfg_order_operations_schedule_idx ON mfg_order_operations (work_center_id, scheduled_start) WHERE scheduled_start IS NOT NULL`);

    // ---- reason codes (scrap, downtime)
    await q(`
      CREATE TABLE mfg_reason_codes (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        kind          text NOT NULL,
        code          text NOT NULL,
        name          text NOT NULL,
        category      text NOT NULL DEFAULT 'other',
        is_planned    boolean NOT NULL DEFAULT false,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_reason_codes_kind_check CHECK (kind IN ('scrap','downtime')),
        CONSTRAINT mfg_reason_codes_category_check CHECK (category IN ('breakdown','changeover','material','quality','planned','labour','other'))
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_reason_codes_code_idx ON mfg_reason_codes (workspace_id, kind, lower(code))`);

    // ---- shop floor
    await q(`
      CREATE TABLE mfg_time_logs (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        order_id         uuid NOT NULL REFERENCES mfg_production_orders(id) ON DELETE CASCADE,
        operation_id     uuid NOT NULL REFERENCES mfg_order_operations(id) ON DELETE CASCADE,
        work_center_id   uuid NOT NULL REFERENCES mfg_work_centers(id),
        user_id          uuid NOT NULL REFERENCES core_users(id),
        employee_id      uuid REFERENCES peo_employees(id),
        kind             text NOT NULL DEFAULT 'run',
        started_at       timestamptz NOT NULL DEFAULT now(),
        ended_at         timestamptz,
        minutes          numeric(12,2) NOT NULL DEFAULT 0,
        good_qty         numeric(18,4) NOT NULL DEFAULT 0,
        scrap_qty        numeric(18,4) NOT NULL DEFAULT 0,
        scrap_reason_id  uuid REFERENCES mfg_reason_codes(id),
        note             text,
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_time_logs_kind_check CHECK (kind IN ('setup','run')),
        CONSTRAINT mfg_time_logs_qty_check CHECK (minutes >= 0 AND good_qty >= 0 AND scrap_qty >= 0),
        CONSTRAINT mfg_time_logs_span_check CHECK (ended_at IS NULL OR ended_at >= started_at)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_time_logs_open_idx ON mfg_time_logs (operation_id, user_id) WHERE ended_at IS NULL`);
    await q(`CREATE INDEX mfg_time_logs_wc_idx ON mfg_time_logs (work_center_id, started_at)`);
    await q(`CREATE INDEX mfg_time_logs_order_idx ON mfg_time_logs (order_id)`);

    await q(`
      CREATE TABLE mfg_downtime (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        work_center_id  uuid NOT NULL REFERENCES mfg_work_centers(id),
        order_id        uuid REFERENCES mfg_production_orders(id) ON DELETE SET NULL,
        reason_id       uuid NOT NULL REFERENCES mfg_reason_codes(id),
        started_at      timestamptz NOT NULL DEFAULT now(),
        ended_at        timestamptz,
        minutes         numeric(12,2) NOT NULL DEFAULT 0,
        note            text,
        reported_by     uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_downtime_span_check CHECK (ended_at IS NULL OR ended_at >= started_at)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_downtime_open_idx ON mfg_downtime (work_center_id) WHERE ended_at IS NULL`);
    await q(`CREATE INDEX mfg_downtime_wc_idx ON mfg_downtime (work_center_id, started_at)`);

    // ---- quality
    await q(`
      CREATE TABLE mfg_inspection_plans (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        item_id         uuid REFERENCES scm_items(id),
        work_center_id  uuid REFERENCES mfg_work_centers(id),
        trigger         text NOT NULL DEFAULT 'final',
        sample_size     numeric(18,4) NOT NULL DEFAULT 1,
        is_active       boolean NOT NULL DEFAULT true,
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_inspection_plans_trigger_check CHECK (trigger IN ('operation','final')),
        CONSTRAINT mfg_inspection_plans_wc_check CHECK (trigger <> 'operation' OR work_center_id IS NOT NULL),
        CONSTRAINT mfg_inspection_plans_sample_check CHECK (sample_size > 0)
      )
    `);
    await q(`CREATE INDEX mfg_inspection_plans_ws_idx ON mfg_inspection_plans (workspace_id, is_active)`);
    await q(`
      CREATE TABLE mfg_inspection_plan_checks (
        id              uuid PRIMARY KEY,
        plan_id         uuid NOT NULL REFERENCES mfg_inspection_plans(id) ON DELETE CASCADE,
        seq             integer NOT NULL,
        characteristic  text NOT NULL,
        kind            text NOT NULL DEFAULT 'pass_fail',
        target          numeric(18,6),
        lower_limit     numeric(18,6),
        upper_limit     numeric(18,6),
        unit            text,
        required        boolean NOT NULL DEFAULT true,
        CONSTRAINT mfg_plan_checks_kind_check CHECK (kind IN ('measure','pass_fail','text')),
        CONSTRAINT mfg_plan_checks_limits_check CHECK (lower_limit IS NULL OR upper_limit IS NULL OR lower_limit <= upper_limit)
      )
    `);
    await q(`CREATE INDEX mfg_plan_checks_plan_idx ON mfg_inspection_plan_checks (plan_id, seq)`);

    await q(`
      CREATE TABLE mfg_quality_checks (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        plan_id         uuid NOT NULL REFERENCES mfg_inspection_plans(id),
        order_id        uuid REFERENCES mfg_production_orders(id) ON DELETE CASCADE,
        operation_id    uuid REFERENCES mfg_order_operations(id) ON DELETE SET NULL,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        batch_id        uuid REFERENCES scm_batches(id),
        trigger         text NOT NULL,
        sample_size     numeric(18,4) NOT NULL DEFAULT 1,
        status          text NOT NULL DEFAULT 'pending',
        result_note     text,
        inspected_by    uuid REFERENCES core_users(id),
        inspected_at    timestamptz,
        ncr_id          uuid,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_quality_checks_status_check CHECK (status IN ('pending','passed','failed','cancelled')),
        CONSTRAINT mfg_quality_checks_trigger_check CHECK (trigger IN ('operation','final','manual'))
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_quality_checks_number_idx ON mfg_quality_checks (workspace_id, number)`);
    await q(`
      CREATE UNIQUE INDEX mfg_quality_checks_once_idx ON mfg_quality_checks (plan_id, order_id, COALESCE(operation_id, '00000000-0000-0000-0000-000000000000'::uuid))
       WHERE order_id IS NOT NULL AND status <> 'cancelled' AND trigger <> 'manual'
    `);
    await q(`CREATE INDEX mfg_quality_checks_ws_idx ON mfg_quality_checks (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX mfg_quality_checks_order_idx ON mfg_quality_checks (order_id)`);
    await q(`
      CREATE TABLE mfg_quality_results (
        id              uuid PRIMARY KEY,
        check_id        uuid NOT NULL REFERENCES mfg_quality_checks(id) ON DELETE CASCADE,
        plan_check_id   uuid REFERENCES mfg_inspection_plan_checks(id) ON DELETE SET NULL,
        seq             integer NOT NULL,
        characteristic  text NOT NULL,
        kind            text NOT NULL,
        target          numeric(18,6),
        lower_limit     numeric(18,6),
        upper_limit     numeric(18,6),
        unit            text,
        required        boolean NOT NULL DEFAULT true,
        value_num       numeric(18,6),
        value_bool      boolean,
        value_text      text,
        passed          boolean
      )
    `);
    await q(`CREATE INDEX mfg_quality_results_check_idx ON mfg_quality_results (check_id, seq)`);

    await q(`
      CREATE TABLE mfg_ncrs (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        number            text NOT NULL,
        title             text NOT NULL,
        source            text NOT NULL DEFAULT 'production',
        severity          text NOT NULL DEFAULT 'minor',
        status            text NOT NULL DEFAULT 'open',
        item_id           uuid REFERENCES scm_items(id),
        order_id          uuid REFERENCES mfg_production_orders(id) ON DELETE SET NULL,
        check_id          uuid REFERENCES mfg_quality_checks(id) ON DELETE SET NULL,
        warehouse_id      uuid REFERENCES scm_warehouses(id),
        batch_id          uuid REFERENCES scm_batches(id),
        quantity          numeric(18,4) NOT NULL DEFAULT 0,
        description       text,
        root_cause        text,
        disposition       text,
        disposition_note  text,
        disposed_qty      numeric(18,4) NOT NULL DEFAULT 0,
        scrapped_value    numeric(18,2) NOT NULL DEFAULT 0,
        owner_user_id     uuid REFERENCES core_users(id),
        due_date          date,
        closed_at         timestamptz,
        closed_by         uuid REFERENCES core_users(id),
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_ncrs_source_check CHECK (source IN ('production','inspection','receiving','customer','internal')),
        CONSTRAINT mfg_ncrs_severity_check CHECK (severity IN ('minor','major','critical')),
        CONSTRAINT mfg_ncrs_status_check CHECK (status IN ('open','investigating','action','closed','cancelled')),
        CONSTRAINT mfg_ncrs_disposition_check CHECK (disposition IS NULL OR disposition IN ('scrap','rework','use_as_is','return_to_vendor')),
        CONSTRAINT mfg_ncrs_qty_check CHECK (quantity >= 0 AND disposed_qty >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_ncrs_number_idx ON mfg_ncrs (workspace_id, number)`);
    await q(`CREATE INDEX mfg_ncrs_ws_idx ON mfg_ncrs (workspace_id, status, created_at DESC)`);
    await q(`ALTER TABLE mfg_quality_checks ADD CONSTRAINT mfg_quality_checks_ncr_fk FOREIGN KEY (ncr_id) REFERENCES mfg_ncrs(id) ON DELETE SET NULL`);
    await q(`
      CREATE TABLE mfg_ncr_actions (
        id             uuid PRIMARY KEY,
        ncr_id         uuid NOT NULL REFERENCES mfg_ncrs(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        kind           text NOT NULL,
        description    text NOT NULL,
        owner_user_id  uuid REFERENCES core_users(id),
        due_date       date,
        status         text NOT NULL DEFAULT 'open',
        done_at        timestamptz,
        done_by        uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_ncr_actions_kind_check CHECK (kind IN ('containment','corrective','preventive')),
        CONSTRAINT mfg_ncr_actions_status_check CHECK (status IN ('open','done'))
      )
    `);
    await q(`CREATE INDEX mfg_ncr_actions_ncr_idx ON mfg_ncr_actions (ncr_id)`);

    // ---- engineering change orders
    await q(`
      CREATE TABLE mfg_change_orders (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        title                text NOT NULL,
        reason               text,
        change_type          text NOT NULL DEFAULT 'design',
        priority             text NOT NULL DEFAULT 'normal',
        item_id              uuid NOT NULL REFERENCES scm_items(id),
        from_bom_id          uuid NOT NULL REFERENCES mfg_boms(id),
        to_bom_id            uuid NOT NULL REFERENCES mfg_boms(id),
        status               text NOT NULL DEFAULT 'draft',
        effective_date       date,
        update_open_orders   boolean NOT NULL DEFAULT true,
        approval_request_id  uuid,
        impact               jsonb NOT NULL DEFAULT '{}'::jsonb,
        submitted_at         timestamptz,
        approved_at          timestamptz,
        implemented_at       timestamptz,
        implemented_by       uuid REFERENCES core_users(id),
        created_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_eco_status_check CHECK (status IN ('draft','pending_approval','approved','implemented','rejected','cancelled')),
        CONSTRAINT mfg_eco_type_check CHECK (change_type IN ('design','cost','supplier','quality','regulatory','other')),
        CONSTRAINT mfg_eco_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT mfg_eco_boms_check CHECK (from_bom_id <> to_bom_id)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_eco_number_idx ON mfg_change_orders (workspace_id, number)`);
    await q(`CREATE UNIQUE INDEX mfg_eco_to_bom_idx ON mfg_change_orders (to_bom_id) WHERE status NOT IN ('rejected','cancelled')`);
    await q(`CREATE INDEX mfg_eco_ws_idx ON mfg_change_orders (workspace_id, status, created_at DESC)`);

    // ---- subcontracting
    await q(`
      CREATE TABLE mfg_subcontract_orders (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        order_id        uuid NOT NULL REFERENCES mfg_production_orders(id),
        operation_id    uuid NOT NULL REFERENCES mfg_order_operations(id),
        vendor_id       uuid NOT NULL REFERENCES scm_vendors(id),
        quantity        numeric(18,4) NOT NULL,
        received_qty    numeric(18,4) NOT NULL DEFAULT 0,
        rejected_qty    numeric(18,4) NOT NULL DEFAULT 0,
        unit_price      numeric(18,4) NOT NULL DEFAULT 0,
        currency        text NOT NULL,
        charge_total    numeric(18,2) NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'draft',
        due_date        date,
        sent_at         timestamptz,
        received_at     timestamptz,
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mfg_sco_status_check CHECK (status IN ('draft','sent','partially_received','received','cancelled')),
        CONSTRAINT mfg_sco_qty_check CHECK (quantity > 0 AND received_qty >= 0 AND rejected_qty >= 0 AND unit_price >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX mfg_sco_number_idx ON mfg_subcontract_orders (workspace_id, number)`);
    await q(`CREATE INDEX mfg_sco_ws_idx ON mfg_subcontract_orders (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX mfg_sco_order_idx ON mfg_subcontract_orders (order_id)`);
    await q(`
      CREATE TABLE mfg_subcontract_materials (
        id              uuid PRIMARY KEY,
        subcontract_id  uuid NOT NULL REFERENCES mfg_subcontract_orders(id) ON DELETE CASCADE,
        material_id     uuid NOT NULL REFERENCES mfg_order_materials(id) ON DELETE CASCADE,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        quantity        numeric(18,4) NOT NULL,
        sent_qty        numeric(18,4) NOT NULL DEFAULT 0,
        sent_value      numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT mfg_sco_materials_qty_check CHECK (quantity >= 0 AND sent_qty >= 0)
      )
    `);
    await q(`CREATE INDEX mfg_sco_materials_idx ON mfg_subcontract_materials (subcontract_id)`);

    // ---- inventory: putaway rules
    await q(`
      CREATE TABLE scm_putaway_rules (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        warehouse_id        uuid NOT NULL REFERENCES scm_warehouses(id),
        priority            integer NOT NULL DEFAULT 100,
        name                text NOT NULL,
        item_id             uuid REFERENCES scm_items(id),
        category_id         uuid REFERENCES scm_categories(id),
        target_location_id  uuid NOT NULL REFERENCES scm_locations(id),
        strategy            text NOT NULL DEFAULT 'consolidate',
        is_active           boolean NOT NULL DEFAULT true,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_putaway_rules_strategy_check CHECK (strategy IN ('fixed','consolidate','empty_bin','any'))
      )
    `);
    await q(`CREATE INDEX scm_putaway_rules_wh_idx ON scm_putaway_rules (warehouse_id, is_active, priority)`);

    // ---- inventory: cycle-count programs
    await q(`
      CREATE TABLE scm_cycle_programs (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        warehouse_id    uuid NOT NULL REFERENCES scm_warehouses(id),
        is_active       boolean NOT NULL DEFAULT true,
        a_days          integer NOT NULL DEFAULT 30,
        b_days          integer NOT NULL DEFAULT 90,
        c_days          integer NOT NULL DEFAULT 180,
        a_share         numeric(6,2) NOT NULL DEFAULT 80,
        b_share         numeric(6,2) NOT NULL DEFAULT 15,
        max_lines       integer NOT NULL DEFAULT 50,
        blind           boolean NOT NULL DEFAULT true,
        tolerance_pct   numeric(6,2) NOT NULL DEFAULT 0,
        last_run_at     timestamptz,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_cycle_programs_days_check CHECK (a_days > 0 AND b_days > 0 AND c_days > 0 AND a_days <= b_days AND b_days <= c_days),
        CONSTRAINT scm_cycle_programs_share_check CHECK (a_share > 0 AND b_share >= 0 AND a_share + b_share < 100),
        CONSTRAINT scm_cycle_programs_lines_check CHECK (max_lines BETWEEN 1 AND 2000 AND tolerance_pct >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_cycle_programs_wh_idx ON scm_cycle_programs (warehouse_id)`);
    await q(`ALTER TABLE scm_stock_counts ADD COLUMN IF NOT EXISTS program_id uuid REFERENCES scm_cycle_programs(id) ON DELETE SET NULL`);
    await q(`CREATE INDEX IF NOT EXISTS scm_stock_counts_program_idx ON scm_stock_counts (program_id) WHERE program_id IS NOT NULL`);

    // ---- inventory: internal replenishment
    await q(`
      CREATE TABLE scm_replenishment_rules (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        warehouse_id         uuid NOT NULL REFERENCES scm_warehouses(id),
        source_warehouse_id  uuid NOT NULL REFERENCES scm_warehouses(id),
        item_id              uuid NOT NULL REFERENCES scm_items(id),
        min_qty              numeric(18,4) NOT NULL,
        max_qty              numeric(18,4) NOT NULL,
        multiple_qty         numeric(18,4) NOT NULL DEFAULT 1,
        is_active            boolean NOT NULL DEFAULT true,
        last_run_at          timestamptz,
        created_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_repl_rules_route_check CHECK (warehouse_id <> source_warehouse_id),
        CONSTRAINT scm_repl_rules_qty_check CHECK (min_qty >= 0 AND max_qty > min_qty AND multiple_qty > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_repl_rules_key_idx ON scm_replenishment_rules (warehouse_id, item_id)`);
    await q(`ALTER TABLE scm_stock_transfers ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'manual'`);

    // ---- inventory: kits
    await q(`
      CREATE TABLE scm_kits (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        name            text,
        is_active       boolean NOT NULL DEFAULT true,
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_kits_item_idx ON scm_kits (item_id)`);
    await q(`
      CREATE TABLE scm_kit_components (
        id        uuid PRIMARY KEY,
        kit_id    uuid NOT NULL REFERENCES scm_kits(id) ON DELETE CASCADE,
        seq       integer NOT NULL,
        item_id   uuid NOT NULL REFERENCES scm_items(id),
        quantity  numeric(18,4) NOT NULL,
        CONSTRAINT scm_kit_components_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_kit_components_item_idx ON scm_kit_components (kit_id, item_id)`);
    await q(`
      CREATE TABLE scm_kit_builds (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        kit_id          uuid NOT NULL REFERENCES scm_kits(id),
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        kind            text NOT NULL,
        warehouse_id    uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id     uuid REFERENCES scm_locations(id),
        quantity        numeric(18,4) NOT NULL,
        unit_cost       numeric(18,4) NOT NULL DEFAULT 0,
        total_value     numeric(18,2) NOT NULL DEFAULT 0,
        reason          text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_kit_builds_kind_check CHECK (kind IN ('assemble','disassemble')),
        CONSTRAINT scm_kit_builds_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_kit_builds_number_idx ON scm_kit_builds (organization_id, number)`);
    await q(`CREATE INDEX scm_kit_builds_ws_idx ON scm_kit_builds (workspace_id, created_at DESC)`);
    await q(`
      CREATE TABLE scm_kit_build_lines (
        id           uuid PRIMARY KEY,
        build_id     uuid NOT NULL REFERENCES scm_kit_builds(id) ON DELETE CASCADE,
        item_id      uuid NOT NULL REFERENCES scm_items(id),
        quantity     numeric(18,4) NOT NULL,
        unit_cost    numeric(18,4) NOT NULL DEFAULT 0,
        total_value  numeric(18,2) NOT NULL DEFAULT 0
      )
    `);
    await q(`CREATE INDEX scm_kit_build_lines_idx ON scm_kit_build_lines (build_id)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON mfg_reason_codes, mfg_time_logs, mfg_downtime, mfg_inspection_plans,
            mfg_inspection_plan_checks, mfg_quality_checks, mfg_quality_results, mfg_ncrs, mfg_ncr_actions, mfg_change_orders,
            mfg_subcontract_orders, mfg_subcontract_materials, scm_putaway_rules, scm_cycle_programs, scm_replenishment_rules,
            scm_kits, scm_kit_components, scm_kit_builds, scm_kit_build_lines TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const t of [
      'scm_kit_build_lines', 'scm_kit_builds', 'scm_kit_components', 'scm_kits', 'scm_replenishment_rules',
      'mfg_subcontract_materials', 'mfg_subcontract_orders', 'mfg_change_orders', 'mfg_ncr_actions',
      'mfg_quality_results',
    ]) {
      await q(`DROP TABLE IF EXISTS ${t}`);
    }
    await q(`ALTER TABLE mfg_quality_checks DROP CONSTRAINT IF EXISTS mfg_quality_checks_ncr_fk`);
    await q(`DROP TABLE IF EXISTS mfg_ncrs`);
    await q(`DROP TABLE IF EXISTS mfg_quality_checks`);
    await q(`DROP TABLE IF EXISTS mfg_inspection_plan_checks`);
    await q(`DROP TABLE IF EXISTS mfg_inspection_plans`);
    await q(`DROP TABLE IF EXISTS mfg_downtime`);
    await q(`DROP TABLE IF EXISTS mfg_time_logs`);
    await q(`DROP TABLE IF EXISTS mfg_reason_codes`);
    await q(`ALTER TABLE scm_stock_counts DROP COLUMN IF EXISTS program_id`);
    await q(`DROP TABLE IF EXISTS scm_cycle_programs`);
    await q(`DROP TABLE IF EXISTS scm_putaway_rules`);
    await q(`ALTER TABLE scm_stock_transfers DROP COLUMN IF EXISTS origin`);
    await q(`DROP INDEX IF EXISTS mfg_order_operations_schedule_idx`);
    for (const c of ['scheduled_start', 'scheduled_end', 'good_qty', 'scrap_qty']) await q(`ALTER TABLE mfg_order_operations DROP COLUMN IF EXISTS ${c}`);
    await q(`ALTER TABLE mfg_work_centers DROP COLUMN IF EXISTS working_days`);
    await q(`ALTER TABLE mfg_work_centers DROP COLUMN IF EXISTS shift_start`);
  }
}
