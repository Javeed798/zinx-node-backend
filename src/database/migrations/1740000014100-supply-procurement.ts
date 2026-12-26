import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Procure-to-receive: requisitions -> RFQs -> vendor quotations -> purchase
 * orders (with immutable revisions) -> goods receipts -> quality inspections
 * -> purchase returns. Document numbers are unique per organization.
 */
export class SupplyProcurement1740000014100 implements MigrationInterface {
  name = 'SupplyProcurement1740000014100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_requisitions (
        id                     uuid PRIMARY KEY,
        organization_id        uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        number                 text NOT NULL,
        title                  text NOT NULL,
        kind                   text NOT NULL DEFAULT 'goods',
        requester_user_id      uuid NOT NULL REFERENCES core_users(id),
        requester_employee_id  uuid REFERENCES peo_employees(id),
        department_id          uuid REFERENCES cfg_options(id),
        cost_center            text,
        work_location_id       uuid REFERENCES peo_locations(id),
        delivery_warehouse_id  uuid REFERENCES scm_warehouses(id),
        delivery_location      text,
        required_by            date,
        priority               text NOT NULL DEFAULT 'normal',
        justification          text,
        preferred_vendor_id    uuid REFERENCES scm_vendors(id),
        budget_id              uuid,
        project_ref            text,
        currency               text NOT NULL DEFAULT 'USD',
        estimated_total        numeric(18,2) NOT NULL DEFAULT 0,
        fulfillment            text NOT NULL DEFAULT 'auto',
        status                 text NOT NULL DEFAULT 'draft',
        approval_request_id    uuid REFERENCES core_approval_requests(id),
        is_emergency           boolean NOT NULL DEFAULT false,
        recurrence_days        integer,
        next_recurrence_on     date,
        parent_requisition_id  uuid REFERENCES scm_requisitions(id),
        source                 text NOT NULL DEFAULT 'portal',
        submitted_at           timestamptz,
        approved_at            timestamptz,
        closed_at              timestamptz,
        cancel_reason          text,
        created_by             uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        deleted_at             timestamptz,
        CONSTRAINT scm_requisitions_kind_check CHECK (kind IN
          ('goods','service','it_equipment','consumable','office_supplies','recurring','emergency','asset_replacement','accessory')),
        CONSTRAINT scm_requisitions_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT scm_requisitions_fulfillment_check CHECK (fulfillment IN ('auto','stock','procure')),
        CONSTRAINT scm_requisitions_source_check CHECK (source IN ('portal','procurement','reorder','recurring','incident')),
        CONSTRAINT scm_requisitions_status_check CHECK (status IN
          ('draft','pending_approval','approved','rejected','returned','cancelled','sourcing','partially_ordered',
           'ordered','partially_fulfilled','fulfilled','closed')),
        CONSTRAINT scm_requisitions_recurrence_check CHECK (recurrence_days IS NULL OR recurrence_days BETWEEN 1 AND 366)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_requisitions_number_idx ON scm_requisitions (organization_id, number)`);
    await q(`CREATE INDEX scm_requisitions_list_idx ON scm_requisitions (workspace_id, status, created_at DESC) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_requisitions_requester_idx ON scm_requisitions (requester_user_id, created_at DESC) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_requisitions_dept_idx ON scm_requisitions (workspace_id, department_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_requisition_lines (
        id                    uuid PRIMARY KEY,
        requisition_id        uuid NOT NULL REFERENCES scm_requisitions(id) ON DELETE CASCADE,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        line_no               integer NOT NULL,
        line_type             text NOT NULL DEFAULT 'item',
        item_id               uuid REFERENCES scm_items(id),
        category_id           uuid REFERENCES scm_categories(id),
        description           text NOT NULL,
        quantity              numeric(18,4) NOT NULL,
        uom_id                uuid REFERENCES scm_uoms(id),
        estimated_unit_price  numeric(18,4) NOT NULL DEFAULT 0,
        estimated_total       numeric(18,2) NOT NULL DEFAULT 0,
        preferred_vendor_id   uuid REFERENCES scm_vendors(id),
        required_by           date,
        reserved_qty          numeric(18,4) NOT NULL DEFAULT 0,
        issued_qty            numeric(18,4) NOT NULL DEFAULT 0,
        ordered_qty           numeric(18,4) NOT NULL DEFAULT 0,
        received_qty          numeric(18,4) NOT NULL DEFAULT 0,
        status                text NOT NULL DEFAULT 'open',
        specifications        text,
        notes                 text,
        CONSTRAINT scm_requisition_lines_type_check CHECK (line_type IN ('item','service')),
        CONSTRAINT scm_requisition_lines_qty_check CHECK (quantity > 0 AND estimated_unit_price >= 0),
        CONSTRAINT scm_requisition_lines_status_check CHECK (status IN ('open','reserved','sourcing','ordered','fulfilled','cancelled')),
        CONSTRAINT scm_requisition_lines_no_key UNIQUE (requisition_id, line_no)
      )
    `);
    await q(`CREATE INDEX scm_requisition_lines_item_idx ON scm_requisition_lines (item_id) WHERE item_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_rfqs (
        id                    uuid PRIMARY KEY,
        organization_id       uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        number                text NOT NULL,
        title                 text NOT NULL,
        description           text,
        requisition_id        uuid REFERENCES scm_requisitions(id),
        status                text NOT NULL DEFAULT 'draft',
        currency              text NOT NULL DEFAULT 'USD',
        issued_at             timestamptz,
        deadline_at           timestamptz NOT NULL,
        delivery_terms        text,
        delivery_location     text,
        delivery_required_by  date,
        payment_terms         text,
        criteria              jsonb NOT NULL DEFAULT '{"price":40,"delivery":20,"quality":15,"terms":10,"warranty":5,"rating":10}'::jsonb,
        awarded_vendor_id     uuid REFERENCES scm_vendors(id),
        awarded_quotation_id  uuid,
        recommendation        text,
        evaluated_by          uuid REFERENCES core_users(id),
        evaluated_at          timestamptz,
        created_by            uuid NOT NULL REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_rfqs_status_check CHECK (status IN ('draft','sent','closed','evaluated','awarded','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_rfqs_number_idx ON scm_rfqs (organization_id, number)`);
    await q(`CREATE INDEX scm_rfqs_list_idx ON scm_rfqs (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_rfq_lines (
        id                   uuid PRIMARY KEY,
        rfq_id               uuid NOT NULL REFERENCES scm_rfqs(id) ON DELETE CASCADE,
        line_no              integer NOT NULL,
        requisition_line_id  uuid REFERENCES scm_requisition_lines(id),
        item_id              uuid REFERENCES scm_items(id),
        description          text NOT NULL,
        quantity             numeric(18,4) NOT NULL,
        uom_id               uuid REFERENCES scm_uoms(id),
        specifications       text,
        CONSTRAINT scm_rfq_lines_qty_check CHECK (quantity > 0),
        CONSTRAINT scm_rfq_lines_no_key UNIQUE (rfq_id, line_no)
      )
    `);

    await q(`
      CREATE TABLE scm_rfq_vendors (
        id              uuid PRIMARY KEY,
        rfq_id          uuid NOT NULL REFERENCES scm_rfqs(id) ON DELETE CASCADE,
        vendor_id       uuid NOT NULL REFERENCES scm_vendors(id),
        status          text NOT NULL DEFAULT 'invited',
        invited_at      timestamptz NOT NULL DEFAULT now(),
        viewed_at       timestamptz,
        responded_at    timestamptz,
        decline_reason  text,
        CONSTRAINT scm_rfq_vendors_status_check CHECK (status IN ('invited','viewed','declined','responded')),
        CONSTRAINT scm_rfq_vendors_key UNIQUE (rfq_id, vendor_id)
      )
    `);
    await q(`CREATE INDEX scm_rfq_vendors_vendor_idx ON scm_rfq_vendors (vendor_id)`);

    await q(`
      CREATE TABLE scm_quotations (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        rfq_id             uuid NOT NULL REFERENCES scm_rfqs(id) ON DELETE CASCADE,
        vendor_id          uuid NOT NULL REFERENCES scm_vendors(id),
        vendor_ref         text,
        status             text NOT NULL DEFAULT 'submitted',
        source             text NOT NULL DEFAULT 'manual',
        currency           text NOT NULL DEFAULT 'USD',
        subtotal           numeric(18,2) NOT NULL DEFAULT 0,
        discount_total     numeric(18,2) NOT NULL DEFAULT 0,
        tax_total          numeric(18,2) NOT NULL DEFAULT 0,
        shipping_total     numeric(18,2) NOT NULL DEFAULT 0,
        total              numeric(18,2) NOT NULL DEFAULT 0,
        delivery_days      integer,
        payment_terms      text,
        payment_terms_days integer,
        warranty_months    integer,
        valid_until        date,
        notes              text,
        submitted_at       timestamptz NOT NULL DEFAULT now(),
        submitted_by       uuid REFERENCES core_users(id),
        score              numeric(6,2),
        evaluation         jsonb NOT NULL DEFAULT '{}'::jsonb,
        evaluator_notes    text,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_quotations_status_check CHECK (status IN ('submitted','under_review','accepted','rejected','withdrawn','expired')),
        CONSTRAINT scm_quotations_source_check CHECK (source IN ('portal','manual','email'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_quotations_active_idx ON scm_quotations (rfq_id, vendor_id) WHERE status <> 'withdrawn'`);
    await q(`ALTER TABLE scm_rfqs ADD CONSTRAINT scm_rfqs_awarded_quotation_fk FOREIGN KEY (awarded_quotation_id) REFERENCES scm_quotations(id)`);

    await q(`
      CREATE TABLE scm_quotation_lines (
        id              uuid PRIMARY KEY,
        quotation_id    uuid NOT NULL REFERENCES scm_quotations(id) ON DELETE CASCADE,
        rfq_line_id     uuid NOT NULL REFERENCES scm_rfq_lines(id),
        quantity        numeric(18,4) NOT NULL,
        unit_price      numeric(18,4) NOT NULL,
        discount_pct    numeric(6,3) NOT NULL DEFAULT 0,
        tax_rate        numeric(6,3) NOT NULL DEFAULT 0,
        line_total      numeric(18,2) NOT NULL,
        delivery_days   integer,
        brand_model     text,
        compliance      text,
        notes           text,
        CONSTRAINT scm_quotation_lines_values_check CHECK (quantity > 0 AND unit_price >= 0 AND discount_pct BETWEEN 0 AND 100 AND tax_rate >= 0),
        CONSTRAINT scm_quotation_lines_key UNIQUE (quotation_id, rfq_line_id)
      )
    `);

    await q(`
      CREATE TABLE scm_purchase_orders (
        id                     uuid PRIMARY KEY,
        organization_id        uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        number                 text NOT NULL,
        revision               integer NOT NULL DEFAULT 0,
        vendor_id              uuid NOT NULL REFERENCES scm_vendors(id),
        requisition_id         uuid REFERENCES scm_requisitions(id),
        rfq_id                 uuid REFERENCES scm_rfqs(id),
        quotation_id           uuid REFERENCES scm_quotations(id),
        status                 text NOT NULL DEFAULT 'draft',
        order_date             date NOT NULL DEFAULT CURRENT_DATE,
        expected_delivery_date date,
        currency               text NOT NULL DEFAULT 'USD',
        exchange_rate          numeric(18,8) NOT NULL DEFAULT 1,
        subtotal               numeric(18,2) NOT NULL DEFAULT 0,
        discount_total         numeric(18,2) NOT NULL DEFAULT 0,
        tax_total              numeric(18,2) NOT NULL DEFAULT 0,
        shipping_total         numeric(18,2) NOT NULL DEFAULT 0,
        other_charges          numeric(18,2) NOT NULL DEFAULT 0,
        total                  numeric(18,2) NOT NULL DEFAULT 0,
        payment_terms          text,
        payment_terms_days     integer NOT NULL DEFAULT 30,
        delivery_warehouse_id  uuid REFERENCES scm_warehouses(id),
        delivery_address       text,
        billing_address        text,
        terms                  text,
        notes                  text,
        budget_id              uuid,
        department_id          uuid REFERENCES cfg_options(id),
        approval_request_id    uuid REFERENCES core_approval_requests(id),
        approved_at            timestamptz,
        sent_at                timestamptz,
        confirmed_at           timestamptz,
        vendor_note            text,
        closed_at              timestamptz,
        cancelled_at           timestamptz,
        cancel_reason          text,
        created_by             uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        deleted_at             timestamptz,
        CONSTRAINT scm_purchase_orders_status_check CHECK (status IN
          ('draft','pending_approval','approved','rejected','sent','confirmed','partially_received','received','closed','cancelled')),
        CONSTRAINT scm_purchase_orders_totals_check CHECK (subtotal >= 0 AND total >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_purchase_orders_number_idx ON scm_purchase_orders (organization_id, number)`);
    await q(`CREATE INDEX scm_purchase_orders_list_idx ON scm_purchase_orders (workspace_id, status, created_at DESC) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_purchase_orders_vendor_idx ON scm_purchase_orders (vendor_id, status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_purchase_orders_req_idx ON scm_purchase_orders (requisition_id) WHERE requisition_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_po_lines (
        id                   uuid PRIMARY KEY,
        po_id                uuid NOT NULL REFERENCES scm_purchase_orders(id) ON DELETE CASCADE,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        line_no              integer NOT NULL,
        requisition_line_id  uuid REFERENCES scm_requisition_lines(id),
        item_id              uuid REFERENCES scm_items(id),
        description          text NOT NULL,
        quantity             numeric(18,4) NOT NULL,
        uom_id               uuid REFERENCES scm_uoms(id),
        conversion_factor    numeric(18,6) NOT NULL DEFAULT 1,
        unit_price           numeric(18,4) NOT NULL,
        discount_pct         numeric(6,3) NOT NULL DEFAULT 0,
        tax_rate             numeric(6,3) NOT NULL DEFAULT 0,
        tax_amount           numeric(18,2) NOT NULL DEFAULT 0,
        line_total           numeric(18,2) NOT NULL DEFAULT 0,
        received_qty         numeric(18,4) NOT NULL DEFAULT 0,
        accepted_qty         numeric(18,4) NOT NULL DEFAULT 0,
        rejected_qty         numeric(18,4) NOT NULL DEFAULT 0,
        returned_qty         numeric(18,4) NOT NULL DEFAULT 0,
        invoiced_qty         numeric(18,4) NOT NULL DEFAULT 0,
        expected_date        date,
        status               text NOT NULL DEFAULT 'open',
        CONSTRAINT scm_po_lines_values_check CHECK (
          quantity > 0 AND unit_price >= 0 AND discount_pct BETWEEN 0 AND 100 AND tax_rate >= 0
          AND received_qty >= 0 AND accepted_qty >= 0 AND rejected_qty >= 0 AND returned_qty >= 0 AND invoiced_qty >= 0),
        CONSTRAINT scm_po_lines_status_check CHECK (status IN ('open','partially_received','received','closed','cancelled')),
        CONSTRAINT scm_po_lines_no_key UNIQUE (po_id, line_no)
      )
    `);
    await q(`CREATE INDEX scm_po_lines_item_idx ON scm_po_lines (item_id) WHERE item_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_po_revisions (
        id              uuid PRIMARY KEY,
        po_id           uuid NOT NULL REFERENCES scm_purchase_orders(id) ON DELETE CASCADE,
        revision        integer NOT NULL,
        snapshot        jsonb NOT NULL,
        change_summary  text NOT NULL,
        changed_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_po_revisions_key UNIQUE (po_id, revision)
      )
    `);
    await q(`CREATE TRIGGER scm_po_revisions_immutable BEFORE UPDATE ON scm_po_revisions FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_po_events (
        id          uuid PRIMARY KEY,
        po_id       uuid NOT NULL REFERENCES scm_purchase_orders(id) ON DELETE CASCADE,
        actor_type  text NOT NULL DEFAULT 'user',
        actor_id    uuid,
        event       text NOT NULL,
        note        text,
        eta         date,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_po_events_event_check CHECK (event IN
          ('created','submitted','approved','rejected','sent','viewed','confirmed','declined','shipped','delivery_update',
           'delayed','received','revised','cancelled','closed','reminder'))
      )
    `);
    await q(`CREATE INDEX scm_po_events_po_idx ON scm_po_events (po_id, created_at)`);

    await q(`
      CREATE TABLE scm_goods_receipts (
        id                     uuid PRIMARY KEY,
        organization_id        uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        number                 text NOT NULL,
        po_id                  uuid NOT NULL REFERENCES scm_purchase_orders(id),
        vendor_id              uuid NOT NULL REFERENCES scm_vendors(id),
        warehouse_id           uuid NOT NULL REFERENCES scm_warehouses(id),
        receiving_location_id  uuid REFERENCES scm_locations(id),
        status                 text NOT NULL DEFAULT 'draft',
        received_at            timestamptz NOT NULL DEFAULT now(),
        received_by            uuid NOT NULL REFERENCES core_users(id),
        receiver_employee_id   uuid REFERENCES peo_employees(id),
        delivery_note_no       text,
        carrier                text,
        vehicle_no             text,
        vendor_invoice_ref     text,
        requires_inspection    boolean NOT NULL DEFAULT true,
        notes                  text,
        posted_at              timestamptz,
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_goods_receipts_status_check CHECK (status IN
          ('draft','pending_inspection','completed','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_goods_receipts_number_idx ON scm_goods_receipts (organization_id, number)`);
    await q(`CREATE INDEX scm_goods_receipts_po_idx ON scm_goods_receipts (po_id)`);
    await q(`CREATE INDEX scm_goods_receipts_list_idx ON scm_goods_receipts (workspace_id, status, received_at DESC)`);

    await q(`
      CREATE TABLE scm_grn_lines (
        id                 uuid PRIMARY KEY,
        grn_id             uuid NOT NULL REFERENCES scm_goods_receipts(id) ON DELETE CASCADE,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        po_line_id         uuid NOT NULL REFERENCES scm_po_lines(id),
        item_id            uuid REFERENCES scm_items(id),
        outstanding_qty    numeric(18,4) NOT NULL,
        received_qty       numeric(18,4) NOT NULL DEFAULT 0,
        damaged_qty        numeric(18,4) NOT NULL DEFAULT 0,
        missing_qty        numeric(18,4) NOT NULL DEFAULT 0,
        excess_qty         numeric(18,4) NOT NULL DEFAULT 0,
        accepted_qty       numeric(18,4) NOT NULL DEFAULT 0,
        rejected_qty       numeric(18,4) NOT NULL DEFAULT 0,
        returned_qty       numeric(18,4) NOT NULL DEFAULT 0,
        batch_id           uuid REFERENCES scm_batches(id),
        batch_no           text,
        manufactured_on    date,
        expiry_date        date,
        serial_nos         text[] NOT NULL DEFAULT '{}',
        location_id        uuid REFERENCES scm_locations(id),
        unit_cost          numeric(18,4) NOT NULL DEFAULT 0,
        inspection_status  text NOT NULL DEFAULT 'not_required',
        notes              text,
        CONSTRAINT scm_grn_lines_qty_check CHECK (
          received_qty >= 0 AND damaged_qty >= 0 AND missing_qty >= 0 AND excess_qty >= 0
          AND accepted_qty >= 0 AND rejected_qty >= 0 AND returned_qty >= 0
          AND damaged_qty <= received_qty AND accepted_qty + rejected_qty <= received_qty - damaged_qty),
        CONSTRAINT scm_grn_lines_inspection_check CHECK (inspection_status IN ('not_required','pending','passed','partial','failed'))
      )
    `);
    await q(`CREATE INDEX scm_grn_lines_grn_idx ON scm_grn_lines (grn_id)`);
    await q(`CREATE INDEX scm_grn_lines_po_line_idx ON scm_grn_lines (po_line_id)`);

    await q(`
      CREATE TABLE scm_inspection_templates (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        category_id   uuid REFERENCES scm_categories(id),
        checklist     jsonb NOT NULL DEFAULT '[]'::jsonb,
        parameters    jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE scm_inspections (
        id             uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        number         text NOT NULL,
        grn_id         uuid NOT NULL REFERENCES scm_goods_receipts(id),
        template_id    uuid REFERENCES scm_inspection_templates(id),
        status         text NOT NULL DEFAULT 'pending',
        checklist      jsonb NOT NULL DEFAULT '[]'::jsonb,
        remarks        text,
        inspector_id   uuid REFERENCES core_users(id),
        inspected_at   timestamptz,
        approved_by    uuid REFERENCES core_users(id),
        approved_at    timestamptz,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_inspections_status_check CHECK (status IN ('pending','completed','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_inspections_number_idx ON scm_inspections (organization_id, number)`);
    await q(`CREATE UNIQUE INDEX scm_inspections_grn_open_idx ON scm_inspections (grn_id) WHERE status = 'pending'`);

    await q(`
      CREATE TABLE scm_inspection_lines (
        id             uuid PRIMARY KEY,
        inspection_id  uuid NOT NULL REFERENCES scm_inspections(id) ON DELETE CASCADE,
        grn_line_id    uuid NOT NULL REFERENCES scm_grn_lines(id),
        inspected_qty  numeric(18,4) NOT NULL,
        accepted_qty   numeric(18,4) NOT NULL,
        rejected_qty   numeric(18,4) NOT NULL,
        parameters     jsonb NOT NULL DEFAULT '[]'::jsonb,
        remarks        text,
        CONSTRAINT scm_inspection_lines_qty_check CHECK (accepted_qty >= 0 AND rejected_qty >= 0 AND accepted_qty + rejected_qty = inspected_qty)
      )
    `);

    await q(`
      CREATE TABLE scm_purchase_returns (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        vendor_id            uuid NOT NULL REFERENCES scm_vendors(id),
        po_id                uuid NOT NULL REFERENCES scm_purchase_orders(id),
        grn_id               uuid REFERENCES scm_goods_receipts(id),
        warehouse_id         uuid NOT NULL REFERENCES scm_warehouses(id),
        reason               text NOT NULL,
        resolution           text NOT NULL DEFAULT 'credit_note',
        status               text NOT NULL DEFAULT 'draft',
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        total                numeric(18,2) NOT NULL DEFAULT 0,
        dispatched_at        timestamptz,
        carrier              text,
        tracking_no          text,
        credit_note_no       text,
        credit_amount        numeric(18,2),
        refund_amount        numeric(18,2),
        refund_status        text,
        replacement_po_id    uuid REFERENCES scm_purchase_orders(id),
        notes                text,
        created_by           uuid NOT NULL REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_purchase_returns_reason_check CHECK (reason IN
          ('damaged','incorrect_item','excess','quality','warranty','expired','other')),
        CONSTRAINT scm_purchase_returns_resolution_check CHECK (resolution IN ('credit_note','replacement','refund','none')),
        CONSTRAINT scm_purchase_returns_status_check CHECK (status IN
          ('draft','pending_approval','approved','dispatched','closed','rejected','cancelled')),
        CONSTRAINT scm_purchase_returns_refund_check CHECK (refund_status IS NULL OR refund_status IN ('pending','received','written_off'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_purchase_returns_number_idx ON scm_purchase_returns (organization_id, number)`);
    await q(`CREATE INDEX scm_purchase_returns_list_idx ON scm_purchase_returns (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_return_lines (
        id           uuid PRIMARY KEY,
        return_id    uuid NOT NULL REFERENCES scm_purchase_returns(id) ON DELETE CASCADE,
        grn_line_id  uuid REFERENCES scm_grn_lines(id),
        po_line_id   uuid NOT NULL REFERENCES scm_po_lines(id),
        item_id      uuid REFERENCES scm_items(id),
        bucket       text NOT NULL DEFAULT 'quarantined',
        location_id  uuid REFERENCES scm_locations(id),
        batch_id     uuid REFERENCES scm_batches(id),
        serial_nos   text[] NOT NULL DEFAULT '{}',
        quantity     numeric(18,4) NOT NULL,
        unit_cost    numeric(18,4) NOT NULL DEFAULT 0,
        line_total   numeric(18,2) NOT NULL DEFAULT 0,
        note         text,
        CONSTRAINT scm_return_lines_qty_check CHECK (quantity > 0),
        CONSTRAINT scm_return_lines_bucket_check CHECK (bucket IN ('on_hand','quarantined','damaged'))
      )
    `);

    for (const table of [
      'scm_requisitions',
      'scm_requisition_lines',
      'scm_rfqs',
      'scm_rfq_lines',
      'scm_rfq_vendors',
      'scm_quotations',
      'scm_quotation_lines',
      'scm_purchase_orders',
      'scm_po_lines',
      'scm_po_events',
      'scm_goods_receipts',
      'scm_grn_lines',
      'scm_inspection_templates',
      'scm_inspections',
      'scm_inspection_lines',
      'scm_purchase_returns',
      'scm_return_lines',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
    await q(`GRANT SELECT, INSERT ON scm_po_revisions TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'scm_return_lines',
      'scm_purchase_returns',
      'scm_inspection_lines',
      'scm_inspections',
      'scm_inspection_templates',
      'scm_grn_lines',
      'scm_goods_receipts',
      'scm_po_events',
      'scm_po_revisions',
      'scm_po_lines',
      'scm_purchase_orders',
      'scm_quotation_lines',
      'scm_quotations',
      'scm_rfq_vendors',
      'scm_rfq_lines',
      'scm_rfqs',
      'scm_requisition_lines',
      'scm_requisitions',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
  }
}
