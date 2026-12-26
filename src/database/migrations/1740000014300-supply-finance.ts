import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Procurement finance without a general ledger: contracts (versioned),
 * procurement budgets with an immutable budget-transaction ledger, vendor
 * invoices with three-way match results, and payment references that an
 * accounting adapter can sync.
 */
export class SupplyFinance1740000014300 implements MigrationInterface {
  name = 'SupplyFinance1740000014300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_contracts (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        title                text NOT NULL,
        contract_type        text NOT NULL DEFAULT 'vendor',
        vendor_id            uuid REFERENCES scm_vendors(id),
        owner_user_id        uuid REFERENCES core_users(id),
        department_id        uuid REFERENCES cfg_options(id),
        status               text NOT NULL DEFAULT 'draft',
        start_date           date NOT NULL,
        end_date             date,
        renewal_date         date,
        notice_days          integer NOT NULL DEFAULT 30,
        auto_renew           boolean NOT NULL DEFAULT false,
        value                numeric(18,2) NOT NULL DEFAULT 0,
        currency             text NOT NULL DEFAULT 'USD',
        payment_terms        text,
        billing_frequency    text,
        description          text,
        current_version      integer NOT NULL DEFAULT 1,
        renewed_from_id      uuid REFERENCES scm_contracts(id),
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        terminated_at        timestamptz,
        termination_reason   text,
        created_by           uuid NOT NULL REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        deleted_at           timestamptz,
        CONSTRAINT scm_contracts_type_check CHECK (contract_type IN
          ('vendor','service','maintenance','software','lease','warranty','purchase','framework','other')),
        CONSTRAINT scm_contracts_status_check CHECK (status IN
          ('draft','pending_approval','active','expired','renewed','terminated','rejected','cancelled')),
        CONSTRAINT scm_contracts_dates_check CHECK (end_date IS NULL OR end_date >= start_date)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_contracts_number_idx ON scm_contracts (organization_id, number)`);
    await q(`CREATE INDEX scm_contracts_list_idx ON scm_contracts (workspace_id, status, end_date) WHERE deleted_at IS NULL`);
    await q(`ALTER TABLE peo_assets ADD CONSTRAINT peo_assets_contract_fk FOREIGN KEY (contract_id) REFERENCES scm_contracts(id)`);
    await q(`ALTER TABLE scm_software_licenses ADD CONSTRAINT scm_software_licenses_contract_fk FOREIGN KEY (contract_id) REFERENCES scm_contracts(id)`);

    await q(`
      CREATE TABLE scm_contract_versions (
        id             uuid PRIMARY KEY,
        contract_id    uuid NOT NULL REFERENCES scm_contracts(id) ON DELETE CASCADE,
        version        integer NOT NULL,
        attachment_id  uuid REFERENCES scm_attachments(id),
        summary        text NOT NULL,
        snapshot       jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by     uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_contract_versions_key UNIQUE (contract_id, version)
      )
    `);
    await q(`CREATE TRIGGER scm_contract_versions_immutable BEFORE UPDATE ON scm_contract_versions FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_budgets (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        code              text NOT NULL,
        name              text NOT NULL,
        fiscal_year       integer NOT NULL,
        period_start      date NOT NULL,
        period_end        date NOT NULL,
        department_id     uuid REFERENCES cfg_options(id),
        work_location_id  uuid REFERENCES peo_locations(id),
        cost_center       text,
        project_ref       text,
        category_id       uuid REFERENCES scm_categories(id),
        currency          text NOT NULL DEFAULT 'USD',
        allocated         numeric(18,2) NOT NULL DEFAULT 0,
        reserved          numeric(18,2) NOT NULL DEFAULT 0,
        committed         numeric(18,2) NOT NULL DEFAULT 0,
        spent             numeric(18,2) NOT NULL DEFAULT 0,
        control_mode      text,
        tolerance_pct     numeric(6,2) NOT NULL DEFAULT 0,
        status            text NOT NULL DEFAULT 'active',
        owner_user_id     uuid REFERENCES core_users(id),
        created_by        uuid NOT NULL REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT scm_budgets_period_check CHECK (period_end >= period_start),
        CONSTRAINT scm_budgets_values_check CHECK (allocated >= 0 AND reserved >= 0 AND committed >= 0 AND spent >= 0),
        CONSTRAINT scm_budgets_mode_check CHECK (control_mode IS NULL OR control_mode IN ('none','warn','block')),
        CONSTRAINT scm_budgets_status_check CHECK (status IN ('draft','active','frozen','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_budgets_code_idx ON scm_budgets (workspace_id, lower(code)) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX scm_budgets_lookup_idx ON scm_budgets (workspace_id, status, period_start, period_end) WHERE deleted_at IS NULL`);
    await q(`ALTER TABLE scm_requisitions ADD CONSTRAINT scm_requisitions_budget_fk FOREIGN KEY (budget_id) REFERENCES scm_budgets(id)`);
    await q(`ALTER TABLE scm_purchase_orders ADD CONSTRAINT scm_purchase_orders_budget_fk FOREIGN KEY (budget_id) REFERENCES scm_budgets(id)`);

    await q(`
      CREATE TABLE scm_budget_transactions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        budget_id     uuid NOT NULL REFERENCES scm_budgets(id),
        bucket        text NOT NULL,
        amount        numeric(18,2) NOT NULL,
        kind          text NOT NULL,
        source_type   text NOT NULL,
        source_id     uuid,
        source_ref    text,
        note          text,
        actor_id      uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_budget_transactions_bucket_check CHECK (bucket IN ('allocated','reserved','committed','spent')),
        CONSTRAINT scm_budget_transactions_kind_check CHECK (kind IN
          ('allocation','adjustment','reserve','release','commit','uncommit','actual','reverse','transfer_in','transfer_out')),
        CONSTRAINT scm_budget_transactions_amount_check CHECK (amount <> 0)
      )
    `);
    await q(`CREATE INDEX scm_budget_transactions_budget_idx ON scm_budget_transactions (budget_id, created_at DESC)`);
    await q(`CREATE INDEX scm_budget_transactions_source_idx ON scm_budget_transactions (source_type, source_id)`);
    await q(`CREATE TRIGGER scm_budget_transactions_immutable BEFORE UPDATE OR DELETE ON scm_budget_transactions FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_vendor_invoices (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        vendor_invoice_no    text NOT NULL,
        normalized_no        text NOT NULL,
        vendor_id            uuid NOT NULL REFERENCES scm_vendors(id),
        po_id                uuid REFERENCES scm_purchase_orders(id),
        kind                 text NOT NULL DEFAULT 'invoice',
        original_invoice_id  uuid REFERENCES scm_vendor_invoices(id),
        invoice_date         date NOT NULL,
        due_date             date NOT NULL,
        currency             text NOT NULL DEFAULT 'USD',
        subtotal             numeric(18,2) NOT NULL DEFAULT 0,
        discount_total       numeric(18,2) NOT NULL DEFAULT 0,
        tax_total            numeric(18,2) NOT NULL DEFAULT 0,
        shipping_total       numeric(18,2) NOT NULL DEFAULT 0,
        total                numeric(18,2) NOT NULL DEFAULT 0,
        amount_paid          numeric(18,2) NOT NULL DEFAULT 0,
        status               text NOT NULL DEFAULT 'submitted',
        match_status         text NOT NULL DEFAULT 'not_matched',
        match_summary        jsonb NOT NULL DEFAULT '{}'::jsonb,
        duplicate_of_id      uuid REFERENCES scm_vendor_invoices(id),
        is_suspected_duplicate boolean NOT NULL DEFAULT false,
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        source               text NOT NULL DEFAULT 'manual',
        submitted_by_vendor_user uuid REFERENCES scm_vendor_users(id),
        hold_reason          text,
        external_ref         text,
        sync_status          text NOT NULL DEFAULT 'not_synced',
        notes                text,
        created_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_vendor_invoices_kind_check CHECK (kind IN ('invoice','credit_note')),
        CONSTRAINT scm_vendor_invoices_status_check CHECK (status IN
          ('draft','submitted','exception','pending_approval','approved','partially_paid','paid','on_hold','rejected','cancelled')),
        CONSTRAINT scm_vendor_invoices_match_check CHECK (match_status IN ('not_matched','matched','mismatch','overridden','not_applicable')),
        CONSTRAINT scm_vendor_invoices_source_check CHECK (source IN ('portal','manual','email','integration')),
        CONSTRAINT scm_vendor_invoices_sync_check CHECK (sync_status IN ('not_synced','pending','synced','failed')),
        CONSTRAINT scm_vendor_invoices_amount_check CHECK (total >= 0 AND amount_paid >= 0 AND amount_paid <= total),
        CONSTRAINT scm_vendor_invoices_due_check CHECK (due_date >= invoice_date)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_vendor_invoices_number_idx ON scm_vendor_invoices (organization_id, number)`);
    await q(`
      CREATE UNIQUE INDEX scm_vendor_invoices_vendor_no_idx ON scm_vendor_invoices (vendor_id, kind, normalized_no)
        WHERE status NOT IN ('rejected','cancelled')
    `);
    await q(`CREATE INDEX scm_vendor_invoices_list_idx ON scm_vendor_invoices (workspace_id, status, due_date)`);
    await q(`CREATE INDEX scm_vendor_invoices_po_idx ON scm_vendor_invoices (po_id) WHERE po_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_invoice_lines (
        id               uuid PRIMARY KEY,
        invoice_id       uuid NOT NULL REFERENCES scm_vendor_invoices(id) ON DELETE CASCADE,
        po_line_id       uuid REFERENCES scm_po_lines(id),
        item_id          uuid REFERENCES scm_items(id),
        description      text NOT NULL,
        quantity         numeric(18,4) NOT NULL,
        unit_price       numeric(18,4) NOT NULL,
        discount_amount  numeric(18,2) NOT NULL DEFAULT 0,
        tax_amount       numeric(18,2) NOT NULL DEFAULT 0,
        line_total       numeric(18,2) NOT NULL,
        CONSTRAINT scm_invoice_lines_values_check CHECK (quantity > 0 AND unit_price >= 0)
      )
    `);
    await q(`CREATE INDEX scm_invoice_lines_po_line_idx ON scm_invoice_lines (po_line_id) WHERE po_line_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_invoice_matches (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        invoice_id          uuid NOT NULL REFERENCES scm_vendor_invoices(id) ON DELETE CASCADE,
        invoice_line_id     uuid REFERENCES scm_invoice_lines(id) ON DELETE CASCADE,
        po_line_id          uuid REFERENCES scm_po_lines(id),
        run_no              integer NOT NULL,
        ordered_qty         numeric(18,4),
        received_qty        numeric(18,4),
        previously_invoiced numeric(18,4),
        invoiced_qty        numeric(18,4),
        po_unit_price       numeric(18,4),
        invoice_unit_price  numeric(18,4),
        po_tax              numeric(18,2),
        invoice_tax         numeric(18,2),
        qty_variance        numeric(18,4),
        price_variance_pct  numeric(10,4),
        amount_variance     numeric(18,2),
        result              text NOT NULL,
        within_tolerance    boolean NOT NULL,
        created_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_invoice_matches_result_check CHECK (result IN
          ('matched','qty_mismatch','price_mismatch','tax_mismatch','not_received','over_invoiced','no_po_line','total_mismatch'))
      )
    `);
    await q(`CREATE INDEX scm_invoice_matches_invoice_idx ON scm_invoice_matches (invoice_id, run_no)`);

    await q(`
      CREATE TABLE scm_payments (
        id             uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        number         text NOT NULL,
        invoice_id     uuid NOT NULL REFERENCES scm_vendor_invoices(id),
        vendor_id      uuid NOT NULL REFERENCES scm_vendors(id),
        amount         numeric(18,2) NOT NULL,
        currency       text NOT NULL,
        paid_on        date,
        scheduled_for  date,
        method         text NOT NULL DEFAULT 'bank_transfer',
        reference      text,
        status         text NOT NULL DEFAULT 'scheduled',
        provider       text NOT NULL DEFAULT 'manual',
        external_ref   text,
        failure_reason text,
        created_by     uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_payments_amount_check CHECK (amount > 0),
        CONSTRAINT scm_payments_method_check CHECK (method IN ('bank_transfer','cheque','card','cash','ach','wire','other')),
        CONSTRAINT scm_payments_status_check CHECK (status IN ('scheduled','processing','paid','failed','reversed','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_payments_number_idx ON scm_payments (organization_id, number)`);
    await q(`CREATE INDEX scm_payments_invoice_idx ON scm_payments (invoice_id)`);

    for (const table of [
      'scm_contracts',
      'scm_budgets',
      'scm_vendor_invoices',
      'scm_invoice_lines',
      'scm_invoice_matches',
      'scm_payments',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
    await q(`GRANT SELECT, INSERT ON scm_contract_versions TO zinx_app`);
    await q(`GRANT SELECT, INSERT ON scm_budget_transactions TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE peo_assets DROP CONSTRAINT IF EXISTS peo_assets_contract_fk`);
    await q(`ALTER TABLE scm_software_licenses DROP CONSTRAINT IF EXISTS scm_software_licenses_contract_fk`);
    await q(`ALTER TABLE scm_requisitions DROP CONSTRAINT IF EXISTS scm_requisitions_budget_fk`);
    await q(`ALTER TABLE scm_purchase_orders DROP CONSTRAINT IF EXISTS scm_purchase_orders_budget_fk`);
    for (const table of [
      'scm_payments',
      'scm_invoice_matches',
      'scm_invoice_lines',
      'scm_vendor_invoices',
      'scm_budget_transactions',
      'scm_budgets',
      'scm_contract_versions',
      'scm_contracts',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
  }
}
