import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Supply Chain planning, strategic sourcing and inbound logistics:
 * - planning profiles, runs and per-item results (forecast, ABC/XYZ, safety stock, reorder point, EOQ, planned orders);
 * - vendor price lists with quantity breaks, and blanket purchase agreements released into purchase orders;
 * - advance shipping notices (ASNs) with tracking events, and landed cost vouchers that revalue received stock.
 * Planning results and posted landed-cost allocations are snapshots: they are never edited after the fact.
 */
export class SupplyPlanningSourcingLogistics1740000020100 implements MigrationInterface {
  name = 'SupplyPlanningSourcingLogistics1740000020100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // ---- planning
    await q(`
      CREATE TABLE scm_planning_profiles (
        item_id             uuid PRIMARY KEY REFERENCES scm_items(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        policy              text NOT NULL DEFAULT 'rop',
        forecast_method     text NOT NULL DEFAULT 'auto',
        service_level       numeric(6,4) NOT NULL DEFAULT 0.95,
        review_period_days  integer NOT NULL DEFAULT 7,
        lead_time_days      integer,
        order_cost          numeric(18,2) NOT NULL DEFAULT 0,
        holding_cost_pct    numeric(6,2) NOT NULL DEFAULT 20,
        min_order_qty       numeric(18,4) NOT NULL DEFAULT 0,
        order_multiple      numeric(18,4) NOT NULL DEFAULT 0,
        is_excluded         boolean NOT NULL DEFAULT false,
        updated_by          uuid REFERENCES core_users(id),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_planning_profiles_policy_check CHECK (policy IN ('rop','min_max','periodic','lot_for_lot')),
        CONSTRAINT scm_planning_profiles_method_check CHECK (forecast_method IN ('auto','sma','ses','holt','croston')),
        CONSTRAINT scm_planning_profiles_service_check CHECK (service_level >= 0.5 AND service_level < 1),
        CONSTRAINT scm_planning_profiles_review_check CHECK (review_period_days BETWEEN 1 AND 365),
        CONSTRAINT scm_planning_profiles_lead_check CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 0 AND 730),
        CONSTRAINT scm_planning_profiles_cost_check CHECK (order_cost >= 0 AND holding_cost_pct >= 0 AND min_order_qty >= 0 AND order_multiple >= 0)
      )
    `);
    await q(`CREATE INDEX scm_planning_profiles_ws_idx ON scm_planning_profiles (workspace_id)`);

    await q(`
      CREATE TABLE scm_planning_runs (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        status          text NOT NULL DEFAULT 'running',
        trigger         text NOT NULL DEFAULT 'manual',
        history_weeks   integer NOT NULL,
        horizon_weeks   integer NOT NULL,
        params          jsonb NOT NULL DEFAULT '{}'::jsonb,
        summary         jsonb NOT NULL DEFAULT '{}'::jsonb,
        item_count      integer NOT NULL DEFAULT 0,
        error           text,
        created_by      uuid REFERENCES core_users(id),
        started_at      timestamptz NOT NULL DEFAULT now(),
        completed_at    timestamptz,
        CONSTRAINT scm_planning_runs_status_check CHECK (status IN ('running','completed','failed')),
        CONSTRAINT scm_planning_runs_trigger_check CHECK (trigger IN ('manual','scheduled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_planning_runs_number_idx ON scm_planning_runs (organization_id, number)`);
    await q(`CREATE INDEX scm_planning_runs_ws_idx ON scm_planning_runs (workspace_id, started_at DESC)`);
    // One run at a time per workspace: a second concurrent run fails on this index instead of racing.
    await q(`CREATE UNIQUE INDEX scm_planning_runs_running_idx ON scm_planning_runs (workspace_id) WHERE status = 'running'`);

    await q(`
      CREATE TABLE scm_planning_results (
        run_id              uuid NOT NULL REFERENCES scm_planning_runs(id) ON DELETE CASCADE,
        item_id             uuid NOT NULL REFERENCES scm_items(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        method              text NOT NULL,
        history             jsonb NOT NULL DEFAULT '[]'::jsonb,
        forecast            jsonb NOT NULL DEFAULT '[]'::jsonb,
        avg_daily_demand    numeric(18,6) NOT NULL DEFAULT 0,
        demand_std_daily    numeric(18,6) NOT NULL DEFAULT 0,
        forecast_error_pct  numeric(9,2),
        bias_pct            numeric(9,2),
        annual_qty          numeric(18,4) NOT NULL DEFAULT 0,
        annual_value        numeric(18,2) NOT NULL DEFAULT 0,
        abc_class           text NOT NULL,
        xyz_class           text NOT NULL,
        cv                  numeric(9,4),
        unit_cost           numeric(18,4) NOT NULL DEFAULT 0,
        lead_time_days      integer NOT NULL DEFAULT 0,
        service_level       numeric(6,4) NOT NULL,
        safety_stock        numeric(18,4) NOT NULL DEFAULT 0,
        reorder_point       numeric(18,4) NOT NULL DEFAULT 0,
        eoq                 numeric(18,4) NOT NULL DEFAULT 0,
        suggested_min       numeric(18,4) NOT NULL DEFAULT 0,
        suggested_max       numeric(18,4) NOT NULL DEFAULT 0,
        on_hand             numeric(18,4) NOT NULL DEFAULT 0,
        available           numeric(18,4) NOT NULL DEFAULT 0,
        on_order            numeric(18,4) NOT NULL DEFAULT 0,
        requested           numeric(18,4) NOT NULL DEFAULT 0,
        coverage_days       numeric(12,2),
        stockout_on         date,
        planned_qty         numeric(18,4) NOT NULL DEFAULT 0,
        order_by            date,
        action              text NOT NULL,
        vendor_id           uuid REFERENCES scm_vendors(id),
        unit_price          numeric(18,4),
        price_source        text,
        current_reorder_level numeric(18,4) NOT NULL DEFAULT 0,
        current_reorder_qty numeric(18,4) NOT NULL DEFAULT 0,
        applied_at          timestamptz,
        requisition_id      uuid REFERENCES scm_requisitions(id),
        PRIMARY KEY (run_id, item_id),
        CONSTRAINT scm_planning_results_abc_check CHECK (abc_class IN ('A','B','C')),
        CONSTRAINT scm_planning_results_xyz_check CHECK (xyz_class IN ('X','Y','Z')),
        CONSTRAINT scm_planning_results_action_check CHECK (action IN ('order','expedite','ok','excess','no_demand'))
      )
    `);
    await q(`CREATE INDEX scm_planning_results_action_idx ON scm_planning_results (run_id, action)`);
    await q(`CREATE INDEX scm_planning_results_item_idx ON scm_planning_results (item_id)`);

    // ---- sourcing: price lists
    await q(`
      CREATE TABLE scm_price_lists (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        vendor_id       uuid NOT NULL REFERENCES scm_vendors(id),
        name            text NOT NULL,
        currency        text NOT NULL,
        valid_from      date NOT NULL,
        valid_to        date,
        status          text NOT NULL DEFAULT 'draft',
        notes           text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        activated_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_price_lists_status_check CHECK (status IN ('draft','active','archived')),
        CONSTRAINT scm_price_lists_dates_check CHECK (valid_to IS NULL OR valid_to >= valid_from)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_price_lists_number_idx ON scm_price_lists (organization_id, number)`);
    await q(`CREATE INDEX scm_price_lists_vendor_idx ON scm_price_lists (workspace_id, vendor_id, status)`);
    await q(`
      CREATE TABLE scm_price_list_lines (
        id              uuid PRIMARY KEY,
        price_list_id   uuid NOT NULL REFERENCES scm_price_lists(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        vendor_sku      text,
        min_qty         numeric(18,4) NOT NULL DEFAULT 0,
        unit_price      numeric(18,4) NOT NULL,
        discount_pct    numeric(6,2) NOT NULL DEFAULT 0,
        lead_time_days  integer,
        CONSTRAINT scm_price_list_lines_price_check CHECK (unit_price >= 0 AND min_qty >= 0 AND discount_pct BETWEEN 0 AND 100),
        CONSTRAINT scm_price_list_lines_lead_check CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 0 AND 730)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_price_list_lines_break_idx ON scm_price_list_lines (price_list_id, item_id, min_qty)`);
    // Best-price lookups go item first.
    await q(`CREATE INDEX scm_price_list_lines_item_idx ON scm_price_list_lines (item_id, min_qty)`);

    // ---- sourcing: blanket purchase agreements
    await q(`
      CREATE TABLE scm_purchase_agreements (
        id                    uuid PRIMARY KEY,
        organization_id       uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        number                text NOT NULL,
        vendor_id             uuid NOT NULL REFERENCES scm_vendors(id),
        contract_id           uuid REFERENCES scm_contracts(id),
        title                 text NOT NULL,
        kind                  text NOT NULL DEFAULT 'quantity',
        currency              text NOT NULL,
        start_date            date NOT NULL,
        end_date              date NOT NULL,
        committed_amount      numeric(18,2),
        payment_terms         text,
        payment_terms_days    integer,
        delivery_warehouse_id uuid REFERENCES scm_warehouses(id),
        notes                 text,
        status                text NOT NULL DEFAULT 'draft',
        approval_request_id   uuid REFERENCES core_approval_requests(id),
        approved_at           timestamptz,
        closed_at             timestamptz,
        close_reason          text,
        created_by            uuid NOT NULL REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_purchase_agreements_kind_check CHECK (kind IN ('quantity','amount')),
        CONSTRAINT scm_purchase_agreements_status_check CHECK (status IN ('draft','pending_approval','active','rejected','closed','cancelled')),
        CONSTRAINT scm_purchase_agreements_dates_check CHECK (end_date >= start_date),
        CONSTRAINT scm_purchase_agreements_amount_check CHECK (kind <> 'amount' OR committed_amount > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_purchase_agreements_number_idx ON scm_purchase_agreements (organization_id, number)`);
    await q(`CREATE INDEX scm_purchase_agreements_list_idx ON scm_purchase_agreements (workspace_id, status, end_date)`);
    await q(`
      CREATE TABLE scm_agreement_lines (
        id              uuid PRIMARY KEY,
        agreement_id    uuid NOT NULL REFERENCES scm_purchase_agreements(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        line_no         integer NOT NULL,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        description     text NOT NULL,
        unit_price      numeric(18,4) NOT NULL,
        discount_pct    numeric(6,2) NOT NULL DEFAULT 0,
        committed_qty   numeric(18,4),
        min_release_qty numeric(18,4) NOT NULL DEFAULT 0,
        CONSTRAINT scm_agreement_lines_check CHECK (unit_price >= 0 AND discount_pct BETWEEN 0 AND 100 AND (committed_qty IS NULL OR committed_qty > 0) AND min_release_qty >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_agreement_lines_item_idx ON scm_agreement_lines (agreement_id, item_id)`);
    await q(`
      CREATE TABLE scm_agreement_releases (
        id              uuid PRIMARY KEY,
        agreement_id    uuid NOT NULL REFERENCES scm_purchase_agreements(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        release_no      integer NOT NULL,
        po_id           uuid NOT NULL REFERENCES scm_purchase_orders(id),
        amount          numeric(18,2) NOT NULL,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_agreement_releases_no_idx ON scm_agreement_releases (agreement_id, release_no)`);
    await q(`CREATE UNIQUE INDEX scm_agreement_releases_po_idx ON scm_agreement_releases (po_id)`);
    await q(`
      CREATE TABLE scm_agreement_release_lines (
        id                 uuid PRIMARY KEY,
        release_id         uuid NOT NULL REFERENCES scm_agreement_releases(id) ON DELETE CASCADE,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        agreement_line_id  uuid NOT NULL REFERENCES scm_agreement_lines(id),
        po_line_id         uuid NOT NULL REFERENCES scm_po_lines(id) ON DELETE CASCADE,
        quantity           numeric(18,4) NOT NULL CHECK (quantity > 0),
        amount             numeric(18,2) NOT NULL
      )
    `);
    await q(`CREATE INDEX scm_agreement_release_lines_line_idx ON scm_agreement_release_lines (agreement_line_id)`);

    // ---- logistics: advance shipping notices
    await q(`
      CREATE TABLE scm_shipments (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        vendor_id            uuid NOT NULL REFERENCES scm_vendors(id),
        po_id                uuid NOT NULL REFERENCES scm_purchase_orders(id),
        status               text NOT NULL DEFAULT 'draft',
        source               text NOT NULL DEFAULT 'manual',
        mode                 text NOT NULL DEFAULT 'road',
        carrier              text,
        tracking_no          text,
        tracking_url         text,
        vendor_ref           text,
        packages             integer,
        gross_weight         numeric(18,3),
        weight_uom           text NOT NULL DEFAULT 'kg',
        shipped_at           timestamptz,
        eta                  date,
        arrived_at           timestamptz,
        received_at          timestamptz,
        grn_id               uuid REFERENCES scm_goods_receipts(id),
        notes                text,
        cancel_reason        text,
        created_by           uuid REFERENCES core_users(id),
        vendor_user_id       uuid REFERENCES scm_vendor_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_shipments_status_check CHECK (status IN ('draft','shipped','in_transit','arrived','received','cancelled')),
        CONSTRAINT scm_shipments_source_check CHECK (source IN ('manual','portal')),
        CONSTRAINT scm_shipments_mode_check CHECK (mode IN ('road','air','sea','rail','courier','other')),
        CONSTRAINT scm_shipments_packages_check CHECK (packages IS NULL OR packages >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_shipments_number_idx ON scm_shipments (organization_id, number)`);
    await q(`CREATE INDEX scm_shipments_list_idx ON scm_shipments (workspace_id, status, eta)`);
    await q(`CREATE INDEX scm_shipments_po_idx ON scm_shipments (po_id)`);
    await q(`CREATE INDEX scm_shipments_vendor_idx ON scm_shipments (vendor_id, created_at DESC)`);
    await q(`
      CREATE TABLE scm_shipment_lines (
        id             uuid PRIMARY KEY,
        shipment_id    uuid NOT NULL REFERENCES scm_shipments(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        po_line_id     uuid NOT NULL REFERENCES scm_po_lines(id),
        item_id        uuid REFERENCES scm_items(id),
        quantity       numeric(18,4) NOT NULL CHECK (quantity > 0),
        received_qty   numeric(18,4) NOT NULL DEFAULT 0,
        batch_no       text,
        manufactured_on date,
        expiry_date    date,
        serial_nos     text[] NOT NULL DEFAULT '{}'
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_shipment_lines_po_line_idx ON scm_shipment_lines (shipment_id, po_line_id)`);
    await q(`CREATE INDEX scm_shipment_lines_open_idx ON scm_shipment_lines (po_line_id)`);
    await q(`
      CREATE TABLE scm_shipment_events (
        id           uuid PRIMARY KEY,
        shipment_id  uuid NOT NULL REFERENCES scm_shipments(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        status       text NOT NULL,
        location     text,
        note         text,
        occurred_at  timestamptz NOT NULL DEFAULT now(),
        actor_type   text NOT NULL,
        actor_id     uuid,
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX scm_shipment_events_idx ON scm_shipment_events (shipment_id, occurred_at)`);

    // ---- logistics: landed cost vouchers
    await q(`
      CREATE TABLE scm_landed_costs (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        status              text NOT NULL DEFAULT 'draft',
        allocation_method   text NOT NULL DEFAULT 'value',
        currency            text NOT NULL,
        description         text NOT NULL,
        vendor_id           uuid REFERENCES scm_vendors(id),
        reference           text,
        total_amount        numeric(18,2) NOT NULL DEFAULT 0,
        capitalized_amount  numeric(18,2) NOT NULL DEFAULT 0,
        expensed_amount     numeric(18,2) NOT NULL DEFAULT 0,
        posted_at           timestamptz,
        posted_by           uuid REFERENCES core_users(id),
        cancelled_at        timestamptz,
        created_by          uuid NOT NULL REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_landed_costs_status_check CHECK (status IN ('draft','posted','cancelled')),
        CONSTRAINT scm_landed_costs_method_check CHECK (allocation_method IN ('value','quantity','equal'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_landed_costs_number_idx ON scm_landed_costs (organization_id, number)`);
    await q(`CREATE INDEX scm_landed_costs_list_idx ON scm_landed_costs (workspace_id, status, created_at DESC)`);
    await q(`
      CREATE TABLE scm_landed_cost_charges (
        id              uuid PRIMARY KEY,
        landed_cost_id  uuid NOT NULL REFERENCES scm_landed_costs(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        charge_type     text NOT NULL,
        description     text,
        amount          numeric(18,2) NOT NULL CHECK (amount > 0),
        CONSTRAINT scm_landed_cost_charges_type_check CHECK (charge_type IN ('freight','duty','customs','insurance','handling','brokerage','other'))
      )
    `);
    await q(`CREATE INDEX scm_landed_cost_charges_idx ON scm_landed_cost_charges (landed_cost_id)`);
    await q(`
      CREATE TABLE scm_landed_cost_receipts (
        landed_cost_id  uuid NOT NULL REFERENCES scm_landed_costs(id) ON DELETE CASCADE,
        grn_id          uuid NOT NULL REFERENCES scm_goods_receipts(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        PRIMARY KEY (landed_cost_id, grn_id)
      )
    `);
    await q(`CREATE INDEX scm_landed_cost_receipts_grn_idx ON scm_landed_cost_receipts (grn_id)`);
    await q(`
      CREATE TABLE scm_landed_cost_allocations (
        id                uuid PRIMARY KEY,
        landed_cost_id    uuid NOT NULL REFERENCES scm_landed_costs(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        grn_line_id       uuid NOT NULL REFERENCES scm_grn_lines(id),
        item_id           uuid NOT NULL REFERENCES scm_items(id),
        warehouse_id      uuid NOT NULL REFERENCES scm_warehouses(id),
        stocked_qty       numeric(18,4) NOT NULL,
        remaining_qty     numeric(18,4) NOT NULL,
        basis             numeric(18,4) NOT NULL,
        amount            numeric(18,2) NOT NULL,
        capitalized       numeric(18,2) NOT NULL,
        expensed          numeric(18,2) NOT NULL,
        unit_cost_before  numeric(18,4) NOT NULL,
        unit_cost_after   numeric(18,4) NOT NULL,
        created_at        timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX scm_landed_cost_allocations_idx ON scm_landed_cost_allocations (landed_cost_id)`);
    await q(`CREATE INDEX scm_landed_cost_allocations_line_idx ON scm_landed_cost_allocations (grn_line_id)`);
    // Posted allocations are the valuation audit trail: they can be added but never changed.
    await q(`
      CREATE OR REPLACE FUNCTION scm_landed_cost_allocations_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'landed cost allocations are append-only' USING ERRCODE = 'P0001';
      END $$
    `);
    await q(`
      CREATE TRIGGER scm_landed_cost_allocations_no_update BEFORE UPDATE OR DELETE ON scm_landed_cost_allocations
      FOR EACH ROW EXECUTE FUNCTION scm_landed_cost_allocations_immutable()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS scm_landed_cost_allocations`);
    await q(`DROP FUNCTION IF EXISTS scm_landed_cost_allocations_immutable()`);
    await q(`DROP TABLE IF EXISTS scm_landed_cost_receipts`);
    await q(`DROP TABLE IF EXISTS scm_landed_cost_charges`);
    await q(`DROP TABLE IF EXISTS scm_landed_costs`);
    await q(`DROP TABLE IF EXISTS scm_shipment_events`);
    await q(`DROP TABLE IF EXISTS scm_shipment_lines`);
    await q(`DROP TABLE IF EXISTS scm_shipments`);
    await q(`DROP TABLE IF EXISTS scm_agreement_release_lines`);
    await q(`DROP TABLE IF EXISTS scm_agreement_releases`);
    await q(`DROP TABLE IF EXISTS scm_agreement_lines`);
    await q(`DROP TABLE IF EXISTS scm_purchase_agreements`);
    await q(`DROP TABLE IF EXISTS scm_price_list_lines`);
    await q(`DROP TABLE IF EXISTS scm_price_lists`);
    await q(`DROP TABLE IF EXISTS scm_planning_results`);
    await q(`DROP TABLE IF EXISTS scm_planning_runs`);
    await q(`DROP TABLE IF EXISTS scm_planning_profiles`);
  }
}
