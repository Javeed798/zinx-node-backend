import type { MigrationInterface, QueryRunner } from 'typeorm';

const ZERO = `'00000000-0000-0000-0000-000000000000'::uuid`;

/**
 * Supply Chain inventory core: vendor master, item catalog, warehouses with a
 * storage-location tree, and the stock engine (balances + append-only ledger,
 * FIFO cost layers, batches, serials, reservations, adjustments, counts,
 * transfers and issues).
 *
 * Invariant: balances only ever change through `StockLedger.post`, which writes
 * one immutable ledger row per bucket movement in the same transaction.
 */
export class SupplyInventory1740000014000 implements MigrationInterface {
  name = 'SupplyInventory1740000014000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // --- Vendors --------------------------------------------------------------
    await q(`
      CREATE TABLE scm_vendors (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        code                text NOT NULL,
        name                text NOT NULL,
        legal_name          text,
        registration_no     text,
        tax_id              text,
        website             text,
        industry            text,
        category_ids        uuid[] NOT NULL DEFAULT '{}',
        email               text,
        phone               text,
        address_line1       text,
        address_line2       text,
        city                text,
        state               text,
        postal_code         text,
        country             text,
        currency            text NOT NULL DEFAULT 'USD',
        payment_terms       text,
        payment_terms_days  integer NOT NULL DEFAULT 30,
        credit_limit        numeric(18,2),
        bank_details        jsonb NOT NULL DEFAULT '{}'::jsonb,
        tax_details         jsonb NOT NULL DEFAULT '{}'::jsonb,
        status              text NOT NULL DEFAULT 'draft',
        status_reason       text,
        rating              numeric(4,2),
        score               numeric(5,2),
        approval_request_id uuid REFERENCES core_approval_requests(id),
        approved_at         timestamptz,
        renewal_due_on      date,
        source              text NOT NULL DEFAULT 'internal',
        notes               text,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        deleted_at          timestamptz,
        CONSTRAINT scm_vendors_status_check CHECK (status IN
          ('draft','pending_verification','pending_approval','active','suspended','blacklisted','inactive','offboarded','rejected')),
        CONSTRAINT scm_vendors_source_check CHECK (source IN ('internal','portal','import'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_vendors_code_idx ON scm_vendors (workspace_id, lower(code)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_vendors_tax_idx ON scm_vendors (workspace_id, lower(tax_id)) WHERE tax_id IS NOT NULL AND deleted_at IS NULL`);
    await q(`CREATE INDEX scm_vendors_list_idx ON scm_vendors (workspace_id, status, name) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_vendor_contacts (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        vendor_id     uuid NOT NULL REFERENCES scm_vendors(id) ON DELETE CASCADE,
        name          text NOT NULL,
        title         text,
        email         text,
        phone         text,
        is_primary    boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX scm_vendor_contacts_vendor_idx ON scm_vendor_contacts (vendor_id)`);

    await q(`
      CREATE TABLE scm_vendor_documents (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        vendor_id      uuid NOT NULL REFERENCES scm_vendors(id) ON DELETE CASCADE,
        doc_type       text NOT NULL,
        title          text NOT NULL,
        number         text,
        issued_on      date,
        expires_on     date,
        attachment_id  uuid REFERENCES scm_attachments(id),
        status         text NOT NULL DEFAULT 'submitted',
        verified_by    uuid REFERENCES core_users(id),
        verified_at    timestamptz,
        note           text,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_vendor_documents_type_check CHECK (doc_type IN
          ('registration','tax','insurance','certification','bank','compliance','contract','other')),
        CONSTRAINT scm_vendor_documents_status_check CHECK (status IN ('submitted','verified','rejected','expired'))
      )
    `);
    await q(`CREATE INDEX scm_vendor_documents_vendor_idx ON scm_vendor_documents (vendor_id)`);
    await q(`CREATE INDEX scm_vendor_documents_expiry_idx ON scm_vendor_documents (expires_on) WHERE status = 'verified'`);

    await q(`
      CREATE TABLE scm_vendor_users (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        vendor_id          uuid NOT NULL REFERENCES scm_vendors(id) ON DELETE CASCADE,
        user_id            uuid REFERENCES core_users(id),
        email              text NOT NULL,
        name               text NOT NULL,
        role               text NOT NULL DEFAULT 'admin',
        status             text NOT NULL DEFAULT 'invited',
        invite_token_hash  text,
        invite_expires_at  timestamptz,
        last_seen_at       timestamptz,
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_vendor_users_role_check CHECK (role IN ('admin','sales','finance','logistics')),
        CONSTRAINT scm_vendor_users_status_check CHECK (status IN ('invited','active','disabled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_vendor_users_vendor_email_idx ON scm_vendor_users (vendor_id, lower(email))`);
    await q(`CREATE UNIQUE INDEX scm_vendor_users_token_idx ON scm_vendor_users (invite_token_hash) WHERE invite_token_hash IS NOT NULL`);
    await q(`CREATE INDEX scm_vendor_users_user_idx ON scm_vendor_users (user_id) WHERE status = 'active'`);

    await q(`
      CREATE TABLE scm_vendor_scores (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        vendor_id          uuid NOT NULL REFERENCES scm_vendors(id) ON DELETE CASCADE,
        period_start       date NOT NULL,
        period_end         date NOT NULL,
        orders             integer NOT NULL DEFAULT 0,
        on_time_rate       numeric(6,2),
        fulfillment_rate   numeric(6,2),
        quality_rate       numeric(6,2),
        return_rate        numeric(6,2),
        price_index        numeric(8,2),
        avg_response_hours numeric(10,2),
        compliance_score   numeric(6,2),
        overall            numeric(6,2),
        computed_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_vendor_scores_period_key UNIQUE (vendor_id, period_start, period_end)
      )
    `);

    // --- Catalog ------------------------------------------------------------
    await q(`
      CREATE TABLE scm_uoms (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        code          text NOT NULL,
        name          text NOT NULL,
        dimension     text NOT NULL DEFAULT 'count',
        decimals      integer NOT NULL DEFAULT 0,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_uoms_dimension_check CHECK (dimension IN ('count','weight','volume','length','area','time','other')),
        CONSTRAINT scm_uoms_decimals_check CHECK (decimals BETWEEN 0 AND 6)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_uoms_code_idx ON scm_uoms (workspace_id, lower(code))`);

    await q(`
      CREATE TABLE scm_categories (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        parent_id          uuid REFERENCES scm_categories(id),
        code               text NOT NULL,
        name               text NOT NULL,
        kind               text NOT NULL DEFAULT 'custom',
        description        text,
        is_asset_class     boolean NOT NULL DEFAULT false,
        is_consumable      boolean NOT NULL DEFAULT false,
        inspection_required boolean,
        is_active          boolean NOT NULL DEFAULT true,
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz,
        CONSTRAINT scm_categories_parent_self_check CHECK (parent_id IS NULL OR parent_id <> id)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_categories_code_idx ON scm_categories (workspace_id, lower(code)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_items (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        sku                  text NOT NULL,
        item_code            text,
        barcode              text,
        qr_token             text NOT NULL,
        name                 text NOT NULL,
        description          text,
        item_type            text NOT NULL DEFAULT 'stock',
        category_id          uuid REFERENCES scm_categories(id),
        subcategory_id       uuid REFERENCES scm_categories(id),
        brand                text,
        manufacturer         text,
        model_number         text,
        stock_uom_id         uuid NOT NULL REFERENCES scm_uoms(id),
        purchase_uom_id      uuid REFERENCES scm_uoms(id),
        min_stock            numeric(18,4) NOT NULL DEFAULT 0,
        max_stock            numeric(18,4),
        reorder_level        numeric(18,4) NOT NULL DEFAULT 0,
        reorder_qty          numeric(18,4) NOT NULL DEFAULT 0,
        standard_cost        numeric(18,4) NOT NULL DEFAULT 0,
        average_cost         numeric(18,4) NOT NULL DEFAULT 0,
        last_purchase_price  numeric(18,4),
        valuation_method     text,
        tax_code             text,
        tax_rate             numeric(6,3) NOT NULL DEFAULT 0,
        preferred_vendor_id  uuid REFERENCES scm_vendors(id),
        images               jsonb NOT NULL DEFAULT '[]'::jsonb,
        specifications       jsonb NOT NULL DEFAULT '{}'::jsonb,
        warranty_months      integer,
        track_batch          boolean NOT NULL DEFAULT false,
        track_serial         boolean NOT NULL DEFAULT false,
        track_expiry         boolean NOT NULL DEFAULT false,
        shelf_life_days      integer,
        lead_time_days       integer,
        default_warehouse_id uuid,
        default_location_id  uuid,
        is_critical          boolean NOT NULL DEFAULT false,
        is_active            boolean NOT NULL DEFAULT true,
        created_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        deleted_at           timestamptz,
        CONSTRAINT scm_items_type_check CHECK (item_type IN ('stock','consumable','asset','service')),
        CONSTRAINT scm_items_valuation_check CHECK (valuation_method IS NULL OR valuation_method IN ('fifo','weighted_average','standard')),
        CONSTRAINT scm_items_levels_check CHECK (min_stock >= 0 AND reorder_level >= 0 AND reorder_qty >= 0 AND (max_stock IS NULL OR max_stock >= min_stock)),
        CONSTRAINT scm_items_cost_check CHECK (standard_cost >= 0 AND average_cost >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_items_sku_idx ON scm_items (workspace_id, lower(sku)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_items_code_idx ON scm_items (workspace_id, lower(item_code)) WHERE item_code IS NOT NULL AND deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_items_barcode_idx ON scm_items (workspace_id, barcode) WHERE barcode IS NOT NULL AND deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_items_qr_idx ON scm_items (qr_token)`);
    await q(`CREATE INDEX scm_items_list_idx ON scm_items (workspace_id, category_id, is_active) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_items_search_idx ON scm_items USING gin (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(sku,'') || ' ' || coalesce(brand,'') || ' ' || coalesce(model_number,'')))`);

    await q(`
      CREATE TABLE scm_item_variants (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        item_id       uuid NOT NULL REFERENCES scm_items(id) ON DELETE CASCADE,
        sku           text NOT NULL,
        name          text NOT NULL,
        attributes    jsonb NOT NULL DEFAULT '{}'::jsonb,
        barcode       text,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_item_variants_sku_idx ON scm_item_variants (workspace_id, lower(sku))`);

    await q(`
      CREATE TABLE scm_uom_conversions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        item_id       uuid REFERENCES scm_items(id) ON DELETE CASCADE,
        from_uom_id   uuid NOT NULL REFERENCES scm_uoms(id),
        to_uom_id     uuid NOT NULL REFERENCES scm_uoms(id),
        factor        numeric(18,6) NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_uom_conversions_factor_check CHECK (factor > 0),
        CONSTRAINT scm_uom_conversions_self_check CHECK (from_uom_id <> to_uom_id)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_uom_conversions_key_idx ON scm_uom_conversions (workspace_id, coalesce(item_id, ${ZERO}), from_uom_id, to_uom_id)`);

    // --- Warehouses ----------------------------------------------------------
    await q(`
      CREATE TABLE scm_warehouses (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        code                 text NOT NULL,
        name                 text NOT NULL,
        kind                 text NOT NULL DEFAULT 'warehouse',
        work_location_id     uuid REFERENCES peo_locations(id),
        address              text,
        city                 text,
        state                text,
        country              text,
        manager_employee_id  uuid REFERENCES peo_employees(id),
        contact_email        text,
        contact_phone        text,
        capacity             numeric(18,2),
        capacity_unit        text,
        status               text NOT NULL DEFAULT 'active',
        is_default           boolean NOT NULL DEFAULT false,
        qr_token             text NOT NULL,
        created_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        deleted_at           timestamptz,
        CONSTRAINT scm_warehouses_kind_check CHECK (kind IN ('warehouse','branch','office','store','virtual')),
        CONSTRAINT scm_warehouses_status_check CHECK (status IN ('active','inactive','maintenance'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_warehouses_code_idx ON scm_warehouses (workspace_id, lower(code)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_warehouses_default_idx ON scm_warehouses (workspace_id) WHERE is_default AND deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_warehouses_qr_idx ON scm_warehouses (qr_token)`);

    await q(`
      CREATE TABLE scm_locations (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        warehouse_id   uuid NOT NULL REFERENCES scm_warehouses(id),
        parent_id      uuid REFERENCES scm_locations(id),
        kind           text NOT NULL DEFAULT 'bin',
        code           text NOT NULL,
        full_code      text NOT NULL,
        name           text,
        capacity       numeric(18,2),
        is_pickable    boolean NOT NULL DEFAULT true,
        is_active      boolean NOT NULL DEFAULT true,
        qr_token       text NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        deleted_at     timestamptz,
        CONSTRAINT scm_locations_kind_check CHECK (kind IN
          ('zone','aisle','rack','shelf','bin','receiving','staging','quarantine','dispatch')),
        CONSTRAINT scm_locations_parent_self_check CHECK (parent_id IS NULL OR parent_id <> id)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_locations_code_idx ON scm_locations (warehouse_id, lower(full_code)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX scm_locations_qr_idx ON scm_locations (qr_token)`);
    await q(`ALTER TABLE scm_items ADD CONSTRAINT scm_items_default_wh_fk FOREIGN KEY (default_warehouse_id) REFERENCES scm_warehouses(id)`);
    await q(`ALTER TABLE scm_items ADD CONSTRAINT scm_items_default_loc_fk FOREIGN KEY (default_location_id) REFERENCES scm_locations(id)`);

    // --- Stock engine --------------------------------------------------------
    await q(`
      CREATE TABLE scm_batches (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        item_id          uuid NOT NULL REFERENCES scm_items(id),
        batch_no         text NOT NULL,
        manufactured_on  date,
        expiry_date      date,
        source_ref       text,
        created_at       timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_batches_key_idx ON scm_batches (item_id, lower(batch_no))`);
    await q(`CREATE INDEX scm_batches_expiry_idx ON scm_batches (workspace_id, expiry_date) WHERE expiry_date IS NOT NULL`);

    await q(`
      CREATE TABLE scm_stock_balances (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        variant_id      uuid REFERENCES scm_item_variants(id),
        warehouse_id    uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id     uuid REFERENCES scm_locations(id),
        batch_id        uuid REFERENCES scm_batches(id),
        on_hand         numeric(18,4) NOT NULL DEFAULT 0,
        reserved        numeric(18,4) NOT NULL DEFAULT 0,
        quarantined     numeric(18,4) NOT NULL DEFAULT 0,
        damaged         numeric(18,4) NOT NULL DEFAULT 0,
        in_transit      numeric(18,4) NOT NULL DEFAULT 0,
        value           numeric(18,4) NOT NULL DEFAULT 0,
        allow_negative  boolean NOT NULL DEFAULT false,
        last_movement_at timestamptz,
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_balances_on_hand_check CHECK (on_hand >= 0 OR allow_negative),
        CONSTRAINT scm_stock_balances_buckets_check CHECK (reserved >= 0 AND quarantined >= 0 AND damaged >= 0 AND in_transit >= 0),
        CONSTRAINT scm_stock_balances_reserved_check CHECK (reserved <= on_hand OR allow_negative)
      )
    `);
    await q(`
      CREATE UNIQUE INDEX scm_stock_balances_key_idx ON scm_stock_balances
        (item_id, coalesce(variant_id, ${ZERO}), warehouse_id, coalesce(location_id, ${ZERO}), coalesce(batch_id, ${ZERO}))
    `);
    await q(`CREATE INDEX scm_stock_balances_ws_idx ON scm_stock_balances (workspace_id, warehouse_id)`);
    await q(`CREATE INDEX scm_stock_balances_item_idx ON scm_stock_balances (workspace_id, item_id)`);

    await q(`
      CREATE TABLE scm_stock_ledger (
        id               uuid PRIMARY KEY,
        seq              bigserial NOT NULL,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        item_id          uuid NOT NULL REFERENCES scm_items(id),
        variant_id       uuid REFERENCES scm_item_variants(id),
        warehouse_id     uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id      uuid REFERENCES scm_locations(id),
        batch_id         uuid REFERENCES scm_batches(id),
        serial_nos       text[] NOT NULL DEFAULT '{}',
        movement_type    text NOT NULL,
        bucket           text NOT NULL,
        quantity         numeric(18,4) NOT NULL,
        balance_after    numeric(18,4) NOT NULL,
        unit_cost        numeric(18,4) NOT NULL DEFAULT 0,
        total_value      numeric(18,4) NOT NULL DEFAULT 0,
        valuation_method text NOT NULL,
        avg_cost_after   numeric(18,4),
        entered_qty      numeric(18,4),
        entered_uom_id   uuid REFERENCES scm_uoms(id),
        reason_code      text NOT NULL,
        reason           text NOT NULL,
        source_type      text NOT NULL,
        source_id        uuid,
        source_line_id   uuid,
        source_ref       text,
        correlation_id   uuid NOT NULL,
        actor_type       text NOT NULL DEFAULT 'user',
        actor_id         uuid,
        occurred_at      timestamptz NOT NULL DEFAULT now(),
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_ledger_bucket_check CHECK (bucket IN ('on_hand','reserved','quarantined','damaged','in_transit')),
        CONSTRAINT scm_stock_ledger_qty_check CHECK (quantity <> 0),
        CONSTRAINT scm_stock_ledger_reason_check CHECK (length(trim(reason)) > 0)
      )
    `);
    await q(`CREATE INDEX scm_stock_ledger_item_idx ON scm_stock_ledger (workspace_id, item_id, seq DESC)`);
    await q(`CREATE INDEX scm_stock_ledger_wh_idx ON scm_stock_ledger (workspace_id, warehouse_id, seq DESC)`);
    await q(`CREATE INDEX scm_stock_ledger_source_idx ON scm_stock_ledger (source_type, source_id)`);
    await q(`CREATE INDEX scm_stock_ledger_time_idx ON scm_stock_ledger (workspace_id, occurred_at DESC)`);
    await q(`CREATE INDEX scm_stock_ledger_corr_idx ON scm_stock_ledger (correlation_id)`);
    await q(`CREATE TRIGGER scm_stock_ledger_immutable BEFORE UPDATE OR DELETE ON scm_stock_ledger FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_cost_layers (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        warehouse_id   uuid NOT NULL REFERENCES scm_warehouses(id),
        ledger_id      uuid NOT NULL REFERENCES scm_stock_ledger(id),
        received_at    timestamptz NOT NULL,
        original_qty   numeric(18,4) NOT NULL,
        remaining_qty  numeric(18,4) NOT NULL,
        unit_cost      numeric(18,4) NOT NULL,
        CONSTRAINT scm_cost_layers_qty_check CHECK (original_qty > 0 AND remaining_qty >= 0 AND remaining_qty <= original_qty)
      )
    `);
    await q(`CREATE INDEX scm_cost_layers_fifo_idx ON scm_cost_layers (item_id, warehouse_id, received_at, id) WHERE remaining_qty > 0`);

    await q(`
      CREATE TABLE scm_serials (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        item_id       uuid NOT NULL REFERENCES scm_items(id),
        serial_no     text NOT NULL,
        batch_id      uuid REFERENCES scm_batches(id),
        warehouse_id  uuid REFERENCES scm_warehouses(id),
        location_id   uuid REFERENCES scm_locations(id),
        status        text NOT NULL DEFAULT 'in_stock',
        asset_id      uuid,
        source_ref    text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_serials_status_check CHECK (status IN
          ('in_stock','quarantined','damaged','reserved','issued','in_transit','returned_to_vendor','capitalized','scrapped','lost'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_serials_key_idx ON scm_serials (item_id, lower(serial_no))`);

    await q(`
      CREATE TABLE scm_reservations (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        number         text NOT NULL,
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        variant_id     uuid REFERENCES scm_item_variants(id),
        warehouse_id   uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id    uuid REFERENCES scm_locations(id),
        batch_id       uuid REFERENCES scm_batches(id),
        quantity       numeric(18,4) NOT NULL,
        fulfilled_qty  numeric(18,4) NOT NULL DEFAULT 0,
        released_qty   numeric(18,4) NOT NULL DEFAULT 0,
        source_type    text NOT NULL,
        source_id      uuid,
        source_ref     text,
        department_id  uuid REFERENCES cfg_options(id),
        employee_id    uuid REFERENCES peo_employees(id),
        project_ref    text,
        status         text NOT NULL DEFAULT 'active',
        expires_at     timestamptz,
        notes          text,
        created_by     uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_reservations_qty_check CHECK (quantity > 0 AND fulfilled_qty >= 0 AND released_qty >= 0 AND fulfilled_qty + released_qty <= quantity),
        CONSTRAINT scm_reservations_source_check CHECK (source_type IN
          ('requisition','employee_request','project','department','work_order','transfer','issue','manual')),
        CONSTRAINT scm_reservations_status_check CHECK (status IN
          ('active','partially_fulfilled','fulfilled','released','expired','cancelled'))
      )
    `);
    await q(`CREATE INDEX scm_reservations_item_idx ON scm_reservations (workspace_id, item_id, status)`);
    await q(`CREATE INDEX scm_reservations_source_idx ON scm_reservations (source_type, source_id)`);
    await q(`CREATE INDEX scm_reservations_expiry_idx ON scm_reservations (expires_at) WHERE status IN ('active','partially_fulfilled')`);

    await q(`
      CREATE TABLE scm_stock_adjustments (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        warehouse_id        uuid NOT NULL REFERENCES scm_warehouses(id),
        reason_code         text NOT NULL,
        reason              text NOT NULL,
        status              text NOT NULL DEFAULT 'draft',
        source_type         text,
        source_id           uuid,
        total_value         numeric(18,2) NOT NULL DEFAULT 0,
        approval_request_id uuid REFERENCES core_approval_requests(id),
        posted_at           timestamptz,
        posted_by           uuid REFERENCES core_users(id),
        created_by          uuid NOT NULL REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_adjustments_reason_check CHECK (reason_code IN
          ('opening','correction','damage','loss','theft','found','expiry','write_off','count_variance','quality','other')),
        CONSTRAINT scm_stock_adjustments_status_check CHECK (status IN
          ('draft','pending_approval','approved','posted','rejected','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_stock_adjustments_number_idx ON scm_stock_adjustments (organization_id, number)`);
    await q(`CREATE INDEX scm_stock_adjustments_list_idx ON scm_stock_adjustments (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_stock_adjustment_lines (
        id             uuid PRIMARY KEY,
        adjustment_id  uuid NOT NULL REFERENCES scm_stock_adjustments(id) ON DELETE CASCADE,
        item_id        uuid NOT NULL REFERENCES scm_items(id),
        location_id    uuid REFERENCES scm_locations(id),
        batch_id       uuid REFERENCES scm_batches(id),
        bucket         text NOT NULL DEFAULT 'on_hand',
        qty_delta      numeric(18,4) NOT NULL,
        unit_cost      numeric(18,4),
        serial_nos     text[] NOT NULL DEFAULT '{}',
        note           text,
        CONSTRAINT scm_stock_adjustment_lines_qty_check CHECK (qty_delta <> 0),
        CONSTRAINT scm_stock_adjustment_lines_bucket_check CHECK (bucket IN ('on_hand','quarantined','damaged'))
      )
    `);

    await q(`
      CREATE TABLE scm_stock_counts (
        id             uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        number         text NOT NULL,
        warehouse_id   uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id    uuid REFERENCES scm_locations(id),
        category_id    uuid REFERENCES scm_categories(id),
        kind           text NOT NULL DEFAULT 'cycle',
        blind          boolean NOT NULL DEFAULT true,
        status         text NOT NULL DEFAULT 'draft',
        scheduled_for  date,
        started_at     timestamptz,
        submitted_at   timestamptz,
        posted_at      timestamptz,
        adjustment_id  uuid REFERENCES scm_stock_adjustments(id),
        notes          text,
        created_by     uuid NOT NULL REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_counts_kind_check CHECK (kind IN ('cycle','full','spot')),
        CONSTRAINT scm_stock_counts_status_check CHECK (status IN ('draft','in_progress','submitted','posted','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_stock_counts_number_idx ON scm_stock_counts (organization_id, number)`);

    await q(`
      CREATE TABLE scm_stock_count_lines (
        id           uuid PRIMARY KEY,
        count_id     uuid NOT NULL REFERENCES scm_stock_counts(id) ON DELETE CASCADE,
        item_id      uuid NOT NULL REFERENCES scm_items(id),
        location_id  uuid REFERENCES scm_locations(id),
        batch_id     uuid REFERENCES scm_batches(id),
        system_qty   numeric(18,4) NOT NULL,
        counted_qty  numeric(18,4),
        unit_cost    numeric(18,4) NOT NULL DEFAULT 0,
        counted_by   uuid REFERENCES core_users(id),
        counted_at   timestamptz,
        note         text,
        CONSTRAINT scm_stock_count_lines_qty_check CHECK (counted_qty IS NULL OR counted_qty >= 0)
      )
    `);
    await q(`CREATE INDEX scm_stock_count_lines_count_idx ON scm_stock_count_lines (count_id)`);

    await q(`
      CREATE TABLE scm_stock_transfers (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        kind                 text NOT NULL DEFAULT 'warehouse',
        from_warehouse_id    uuid NOT NULL REFERENCES scm_warehouses(id),
        to_warehouse_id      uuid NOT NULL REFERENCES scm_warehouses(id),
        to_department_id     uuid REFERENCES cfg_options(id),
        status               text NOT NULL DEFAULT 'draft',
        required_by          date,
        carrier              text,
        tracking_no          text,
        qr_token             text NOT NULL,
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        dispatched_at        timestamptz,
        dispatched_by        uuid REFERENCES core_users(id),
        received_at          timestamptz,
        received_by          uuid REFERENCES core_users(id),
        rejection_reason     text,
        notes                text,
        created_by           uuid NOT NULL REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_transfers_kind_check CHECK (kind IN ('warehouse','branch','office','department','location')),
        CONSTRAINT scm_stock_transfers_status_check CHECK (status IN
          ('draft','pending_approval','approved','in_transit','partially_received','received','rejected','cancelled')),
        CONSTRAINT scm_stock_transfers_route_check CHECK (from_warehouse_id <> to_warehouse_id OR kind IN ('department','location'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_stock_transfers_number_idx ON scm_stock_transfers (organization_id, number)`);
    await q(`CREATE UNIQUE INDEX scm_stock_transfers_qr_idx ON scm_stock_transfers (qr_token)`);
    await q(`CREATE INDEX scm_stock_transfers_list_idx ON scm_stock_transfers (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_stock_transfer_lines (
        id                uuid PRIMARY KEY,
        transfer_id       uuid NOT NULL REFERENCES scm_stock_transfers(id) ON DELETE CASCADE,
        item_id           uuid NOT NULL REFERENCES scm_items(id),
        batch_id          uuid REFERENCES scm_batches(id),
        from_location_id  uuid REFERENCES scm_locations(id),
        to_location_id    uuid REFERENCES scm_locations(id),
        serial_nos        text[] NOT NULL DEFAULT '{}',
        requested_qty     numeric(18,4) NOT NULL,
        dispatched_qty    numeric(18,4) NOT NULL DEFAULT 0,
        received_qty      numeric(18,4) NOT NULL DEFAULT 0,
        damaged_qty       numeric(18,4) NOT NULL DEFAULT 0,
        unit_cost         numeric(18,4) NOT NULL DEFAULT 0,
        CONSTRAINT scm_stock_transfer_lines_qty_check CHECK (
          requested_qty > 0 AND dispatched_qty >= 0 AND received_qty >= 0 AND damaged_qty >= 0
          AND dispatched_qty <= requested_qty AND received_qty + damaged_qty <= dispatched_qty)
      )
    `);

    await q(`
      CREATE TABLE scm_stock_issues (
        id                     uuid PRIMARY KEY,
        organization_id        uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        number                 text NOT NULL,
        warehouse_id           uuid NOT NULL REFERENCES scm_warehouses(id),
        issue_type             text NOT NULL DEFAULT 'requisition',
        source_type            text,
        source_id              uuid,
        source_ref             text,
        recipient_employee_id  uuid REFERENCES peo_employees(id),
        department_id          uuid REFERENCES cfg_options(id),
        status                 text NOT NULL DEFAULT 'draft',
        picked_at              timestamptz,
        packed_at              timestamptz,
        issued_at              timestamptz,
        issued_by              uuid REFERENCES core_users(id),
        notes                  text,
        created_by             uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_stock_issues_type_check CHECK (issue_type IN
          ('requisition','consumable','project','department','work_order','maintenance','other')),
        CONSTRAINT scm_stock_issues_status_check CHECK (status IN ('draft','picking','packed','issued','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_stock_issues_number_idx ON scm_stock_issues (organization_id, number)`);
    await q(`CREATE INDEX scm_stock_issues_list_idx ON scm_stock_issues (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX scm_stock_issues_dept_idx ON scm_stock_issues (workspace_id, department_id, issued_at)`);

    await q(`
      CREATE TABLE scm_stock_issue_lines (
        id              uuid PRIMARY KEY,
        issue_id        uuid NOT NULL REFERENCES scm_stock_issues(id) ON DELETE CASCADE,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        location_id     uuid REFERENCES scm_locations(id),
        batch_id        uuid REFERENCES scm_batches(id),
        reservation_id  uuid REFERENCES scm_reservations(id),
        source_line_id  uuid,
        serial_nos      text[] NOT NULL DEFAULT '{}',
        requested_qty   numeric(18,4) NOT NULL,
        picked_qty      numeric(18,4) NOT NULL DEFAULT 0,
        issued_qty      numeric(18,4) NOT NULL DEFAULT 0,
        unit_cost       numeric(18,4) NOT NULL DEFAULT 0,
        CONSTRAINT scm_stock_issue_lines_qty_check CHECK (requested_qty > 0 AND picked_qty >= 0 AND issued_qty >= 0 AND issued_qty <= requested_qty)
      )
    `);

    await q(`
      CREATE TABLE scm_reorder_suggestions (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        warehouse_id    uuid REFERENCES scm_warehouses(id),
        available_qty   numeric(18,4) NOT NULL,
        reorder_level   numeric(18,4) NOT NULL,
        suggested_qty   numeric(18,4) NOT NULL,
        reason          text NOT NULL,
        status          text NOT NULL DEFAULT 'open',
        requisition_id  uuid,
        resolved_by     uuid REFERENCES core_users(id),
        resolved_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_reorder_suggestions_status_check CHECK (status IN ('open','converted','dismissed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_reorder_suggestions_open_idx ON scm_reorder_suggestions (item_id, coalesce(warehouse_id, ${ZERO})) WHERE status = 'open'`);

    for (const table of [
      'scm_vendors',
      'scm_vendor_contacts',
      'scm_vendor_documents',
      'scm_vendor_users',
      'scm_vendor_scores',
      'scm_uoms',
      'scm_categories',
      'scm_items',
      'scm_item_variants',
      'scm_uom_conversions',
      'scm_warehouses',
      'scm_locations',
      'scm_batches',
      'scm_stock_balances',
      'scm_cost_layers',
      'scm_serials',
      'scm_reservations',
      'scm_stock_adjustments',
      'scm_stock_adjustment_lines',
      'scm_stock_counts',
      'scm_stock_count_lines',
      'scm_stock_transfers',
      'scm_stock_transfer_lines',
      'scm_stock_issues',
      'scm_stock_issue_lines',
      'scm_reorder_suggestions',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
    await q(`GRANT SELECT, INSERT ON scm_stock_ledger TO zinx_app`);
    await q(`GRANT USAGE, SELECT ON SEQUENCE scm_stock_ledger_seq_seq TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'scm_reorder_suggestions',
      'scm_stock_issue_lines',
      'scm_stock_issues',
      'scm_stock_transfer_lines',
      'scm_stock_transfers',
      'scm_stock_count_lines',
      'scm_stock_counts',
      'scm_stock_adjustment_lines',
      'scm_stock_adjustments',
      'scm_reservations',
      'scm_serials',
      'scm_cost_layers',
      'scm_stock_ledger',
      'scm_stock_balances',
      'scm_batches',
      'scm_items',
      'scm_locations',
      'scm_warehouses',
      'scm_uom_conversions',
      'scm_item_variants',
      'scm_categories',
      'scm_uoms',
      'scm_vendor_scores',
      'scm_vendor_users',
      'scm_vendor_documents',
      'scm_vendor_contacts',
      'scm_vendors',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
  }
}
