import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Enterprise asset lifecycle on top of the existing `peo_assets` register
 * (extended in place so People > Assets keeps working), plus assignments,
 * acknowledgements, history, incidents, maintenance, depreciation, disposals,
 * software licences, asset audits and offboarding recovery.
 */
export class SupplyAssets1740000014200 implements MigrationInterface {
  name = 'SupplyAssets1740000014200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_asset_categories (
        id                          uuid PRIMARY KEY,
        workspace_id                uuid NOT NULL REFERENCES core_workspaces(id),
        code                        text NOT NULL,
        name                        text NOT NULL,
        parent_id                   uuid REFERENCES scm_asset_categories(id),
        item_category_id            uuid REFERENCES scm_categories(id),
        is_it                       boolean NOT NULL DEFAULT false,
        default_useful_life_months  integer NOT NULL DEFAULT 36,
        default_depreciation_method text NOT NULL DEFAULT 'straight_line',
        default_salvage_pct         numeric(6,2) NOT NULL DEFAULT 0,
        requires_acknowledgement    boolean NOT NULL DEFAULT true,
        max_per_employee            integer,
        maintenance_interval_days   integer,
        is_active                   boolean NOT NULL DEFAULT true,
        created_at                  timestamptz NOT NULL DEFAULT now(),
        updated_at                  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_categories_method_check CHECK (default_depreciation_method IN ('straight_line','declining_balance','none')),
        CONSTRAINT scm_asset_categories_max_check CHECK (max_per_employee IS NULL OR max_per_employee >= 1)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_categories_code_idx ON scm_asset_categories (workspace_id, lower(code))`);

    await q(`ALTER TABLE peo_assets DROP CONSTRAINT IF EXISTS peo_assets_status_check`);
    await q(`
      ALTER TABLE peo_assets ADD CONSTRAINT peo_assets_status_check CHECK (status IN
        ('available','assigned','repair','retired','lost','reserved','in_transit','damaged','pending_disposal','disposed'))
    `);
    await q(`
      ALTER TABLE peo_assets
        ADD COLUMN organization_id          uuid REFERENCES core_organizations(id),
        ADD COLUMN asset_category_id        uuid REFERENCES scm_asset_categories(id),
        ADD COLUMN item_id                  uuid REFERENCES scm_items(id),
        ADD COLUMN manufacturer             text,
        ADD COLUMN model                    text,
        ADD COLUMN vendor_id                uuid REFERENCES scm_vendors(id),
        ADD COLUMN po_id                    uuid REFERENCES scm_purchase_orders(id),
        ADD COLUMN po_line_id               uuid REFERENCES scm_po_lines(id),
        ADD COLUMN grn_id                   uuid REFERENCES scm_goods_receipts(id),
        ADD COLUMN contract_id              uuid,
        ADD COLUMN currency                 text NOT NULL DEFAULT 'USD',
        ADD COLUMN warranty_start           date,
        ADD COLUMN warranty_end             date,
        ADD COLUMN useful_life_months       integer,
        ADD COLUMN depreciation_method      text NOT NULL DEFAULT 'straight_line',
        ADD COLUMN salvage_value            numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN accumulated_depreciation numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN current_value            numeric(14,2),
        ADD COLUMN depreciated_through      date,
        ADD COLUMN warehouse_id             uuid REFERENCES scm_warehouses(id),
        ADD COLUMN storage_location_id      uuid REFERENCES scm_locations(id),
        ADD COLUMN work_location_id         uuid REFERENCES peo_locations(id),
        ADD COLUMN physical_location        text,
        ADD COLUMN condition                text NOT NULL DEFAULT 'good',
        ADD COLUMN assigned_department_id   uuid REFERENCES cfg_options(id),
        ADD COLUMN qr_token                 text,
        ADD COLUMN photos                   jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN specifications           jsonb NOT NULL DEFAULT '{}'::jsonb,
        ADD COLUMN is_it_asset              boolean NOT NULL DEFAULT false,
        ADD COLUMN hostname                 text,
        ADD COLUMN mac_address              text,
        ADD COLUMN os_name                  text,
        ADD COLUMN mdm_device_id            text,
        ADD COLUMN retired_at               timestamptz,
        ADD COLUMN updated_by               uuid REFERENCES core_users(id)
    `);
    await q(`
      ALTER TABLE peo_assets
        ADD CONSTRAINT peo_assets_condition_check CHECK (condition IN ('new','good','fair','poor','damaged','unusable')),
        ADD CONSTRAINT peo_assets_depreciation_check CHECK (depreciation_method IN ('straight_line','declining_balance','none'))
    `);
    await q(`UPDATE peo_assets a SET organization_id = w.organization_id, qr_token = replace(gen_random_uuid()::text, '-', '') FROM core_workspaces w WHERE w.id = a.workspace_id`);
    await q(`UPDATE peo_assets SET current_value = purchase_value WHERE current_value IS NULL`);
    await q(`CREATE UNIQUE INDEX peo_assets_qr_idx ON peo_assets (qr_token) WHERE qr_token IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX peo_assets_serial_idx ON peo_assets (workspace_id, lower(serial_number)) WHERE serial_number IS NOT NULL AND deleted_at IS NULL`);
    await q(`CREATE INDEX peo_assets_category_idx ON peo_assets (workspace_id, asset_category_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX peo_assets_warranty_idx ON peo_assets (workspace_id, warranty_end) WHERE warranty_end IS NOT NULL AND deleted_at IS NULL`);
    await q(`CREATE INDEX peo_assets_assignee_idx ON peo_assets (assigned_to) WHERE assigned_to IS NOT NULL AND deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_asset_assignments (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id             uuid NOT NULL REFERENCES peo_assets(id),
        assignee_type        text NOT NULL DEFAULT 'employee',
        employee_id          uuid REFERENCES peo_employees(id),
        department_id        uuid REFERENCES cfg_options(id),
        team_id              uuid,
        work_location_id     uuid REFERENCES peo_locations(id),
        project_ref          text,
        status               text NOT NULL DEFAULT 'pending_acknowledgement',
        assigned_at          timestamptz NOT NULL DEFAULT now(),
        expected_return_on   date,
        returned_at          timestamptz,
        condition_out        text NOT NULL DEFAULT 'good',
        condition_in         text,
        requisition_id       uuid REFERENCES scm_requisitions(id),
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        issued_by            uuid REFERENCES core_users(id),
        received_by          uuid REFERENCES core_users(id),
        notes                text,
        return_notes         text,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_assignments_type_check CHECK (assignee_type IN ('employee','department','team','location','project')),
        CONSTRAINT scm_asset_assignments_status_check CHECK (status IN
          ('pending_approval','pending_acknowledgement','active','return_requested','returned','lost','damaged','written_off','cancelled')),
        CONSTRAINT scm_asset_assignments_target_check CHECK (
          (assignee_type = 'employee' AND employee_id IS NOT NULL) OR
          (assignee_type = 'department' AND department_id IS NOT NULL) OR
          (assignee_type = 'team' AND team_id IS NOT NULL) OR
          (assignee_type = 'location' AND work_location_id IS NOT NULL) OR
          (assignee_type = 'project' AND project_ref IS NOT NULL))
      )
    `);
    await q(`
      CREATE UNIQUE INDEX scm_asset_assignments_open_idx ON scm_asset_assignments (asset_id)
        WHERE status IN ('pending_approval','pending_acknowledgement','active','return_requested')
    `);
    await q(`CREATE INDEX scm_asset_assignments_employee_idx ON scm_asset_assignments (employee_id, status)`);
    await q(`CREATE INDEX scm_asset_assignments_asset_idx ON scm_asset_assignments (asset_id, assigned_at DESC)`);

    await q(`
      CREATE TABLE scm_asset_acknowledgements (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        assignment_id        uuid NOT NULL REFERENCES scm_asset_assignments(id),
        employee_id          uuid REFERENCES peo_employees(id),
        user_id              uuid REFERENCES core_users(id),
        status               text NOT NULL DEFAULT 'pending',
        terms                text NOT NULL,
        signature_name       text,
        condition_confirmed  text,
        remarks              text,
        accepted_at          timestamptz,
        ip                   text,
        user_agent           text,
        created_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_acknowledgements_status_check CHECK (status IN ('pending','accepted','disputed','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_acknowledgements_assignment_idx ON scm_asset_acknowledgements (assignment_id) WHERE status <> 'void'`);
    await q(`CREATE INDEX scm_asset_acknowledgements_user_idx ON scm_asset_acknowledgements (user_id, status)`);

    await q(`
      CREATE TABLE scm_asset_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id      uuid NOT NULL REFERENCES peo_assets(id),
        event         text NOT NULL,
        actor_id      uuid REFERENCES core_users(id),
        summary       text NOT NULL,
        data          jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX scm_asset_events_asset_idx ON scm_asset_events (asset_id, created_at DESC)`);
    await q(`CREATE TRIGGER scm_asset_events_immutable BEFORE UPDATE OR DELETE ON scm_asset_events FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_asset_incidents (
        id                          uuid PRIMARY KEY,
        organization_id             uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id                uuid NOT NULL REFERENCES core_workspaces(id),
        number                      text NOT NULL,
        asset_id                    uuid NOT NULL REFERENCES peo_assets(id),
        assignment_id               uuid REFERENCES scm_asset_assignments(id),
        employee_id                 uuid REFERENCES peo_employees(id),
        kind                        text NOT NULL,
        description                 text NOT NULL,
        occurred_on                 date,
        status                      text NOT NULL DEFAULT 'open',
        resolution                  text,
        maintenance_order_id        uuid,
        replacement_requisition_id  uuid REFERENCES scm_requisitions(id),
        reported_by                 uuid NOT NULL REFERENCES core_users(id),
        resolved_by                 uuid REFERENCES core_users(id),
        resolved_at                 timestamptz,
        created_at                  timestamptz NOT NULL DEFAULT now(),
        updated_at                  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_incidents_kind_check CHECK (kind IN ('damage','loss','return_request','replacement_request','malfunction')),
        CONSTRAINT scm_asset_incidents_status_check CHECK (status IN ('open','in_progress','resolved','rejected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_incidents_number_idx ON scm_asset_incidents (organization_id, number)`);
    await q(`CREATE INDEX scm_asset_incidents_list_idx ON scm_asset_incidents (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_maintenance_plans (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id          uuid NOT NULL REFERENCES peo_assets(id),
        name              text NOT NULL,
        interval_days     integer NOT NULL,
        next_due_on       date NOT NULL,
        last_done_on      date,
        vendor_id         uuid REFERENCES scm_vendors(id),
        checklist         jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_active         boolean NOT NULL DEFAULT true,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_maintenance_plans_interval_check CHECK (interval_days BETWEEN 1 AND 3650)
      )
    `);
    await q(`CREATE INDEX scm_maintenance_plans_due_idx ON scm_maintenance_plans (workspace_id, next_due_on) WHERE is_active`);

    await q(`
      CREATE TABLE scm_maintenance_orders (
        id                     uuid PRIMARY KEY,
        organization_id        uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id),
        number                 text NOT NULL,
        asset_id               uuid NOT NULL REFERENCES peo_assets(id),
        plan_id                uuid REFERENCES scm_maintenance_plans(id),
        incident_id            uuid REFERENCES scm_asset_incidents(id),
        kind                   text NOT NULL DEFAULT 'corrective',
        priority               text NOT NULL DEFAULT 'normal',
        status                 text NOT NULL DEFAULT 'requested',
        title                  text NOT NULL,
        description            text,
        provider_type          text NOT NULL DEFAULT 'internal',
        vendor_id              uuid REFERENCES scm_vendors(id),
        technician_employee_id uuid REFERENCES peo_employees(id),
        estimate_amount        numeric(14,2),
        labour_cost            numeric(14,2) NOT NULL DEFAULT 0,
        parts_cost             numeric(14,2) NOT NULL DEFAULT 0,
        currency               text NOT NULL DEFAULT 'USD',
        approval_request_id    uuid REFERENCES core_approval_requests(id),
        scheduled_for          date,
        due_by                 date,
        started_at             timestamptz,
        completed_at           timestamptz,
        downtime_minutes       integer,
        asset_status_before    text,
        warranty_claim         boolean NOT NULL DEFAULT false,
        warranty_claim_ref     text,
        warranty_claim_status  text,
        resolution             text,
        requested_by           uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_maintenance_orders_kind_check CHECK (kind IN ('preventive','corrective','scheduled','emergency','warranty','upgrade')),
        CONSTRAINT scm_maintenance_orders_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT scm_maintenance_orders_status_check CHECK (status IN
          ('requested','pending_approval','approved','scheduled','in_progress','on_hold','completed','cancelled','rejected')),
        CONSTRAINT scm_maintenance_orders_provider_check CHECK (provider_type IN ('internal','vendor')),
        CONSTRAINT scm_maintenance_orders_claim_check CHECK (warranty_claim_status IS NULL OR warranty_claim_status IN ('filed','accepted','rejected','settled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_maintenance_orders_number_idx ON scm_maintenance_orders (organization_id, number)`);
    await q(`CREATE INDEX scm_maintenance_orders_list_idx ON scm_maintenance_orders (workspace_id, status, created_at DESC)`);
    await q(`CREATE INDEX scm_maintenance_orders_asset_idx ON scm_maintenance_orders (asset_id, created_at DESC)`);
    await q(`ALTER TABLE scm_asset_incidents ADD CONSTRAINT scm_asset_incidents_mo_fk FOREIGN KEY (maintenance_order_id) REFERENCES scm_maintenance_orders(id)`);

    await q(`
      CREATE TABLE scm_maintenance_parts (
        id            uuid PRIMARY KEY,
        order_id      uuid NOT NULL REFERENCES scm_maintenance_orders(id) ON DELETE CASCADE,
        item_id       uuid NOT NULL REFERENCES scm_items(id),
        warehouse_id  uuid NOT NULL REFERENCES scm_warehouses(id),
        location_id   uuid REFERENCES scm_locations(id),
        quantity      numeric(18,4) NOT NULL,
        unit_cost     numeric(18,4) NOT NULL DEFAULT 0,
        issued_at     timestamptz NOT NULL DEFAULT now(),
        issued_by     uuid REFERENCES core_users(id),
        CONSTRAINT scm_maintenance_parts_qty_check CHECK (quantity > 0)
      )
    `);

    await q(`
      CREATE TABLE scm_asset_depreciation (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id              uuid NOT NULL REFERENCES peo_assets(id),
        period_end            date NOT NULL,
        method                text NOT NULL,
        opening_value         numeric(14,2) NOT NULL,
        amount                numeric(14,2) NOT NULL,
        closing_value         numeric(14,2) NOT NULL,
        accumulated           numeric(14,2) NOT NULL,
        created_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_depreciation_key UNIQUE (asset_id, period_end),
        CONSTRAINT scm_asset_depreciation_values_check CHECK (amount >= 0 AND closing_value >= 0)
      )
    `);
    await q(`CREATE TRIGGER scm_asset_depreciation_immutable BEFORE UPDATE OR DELETE ON scm_asset_depreciation FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_asset_disposals (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        number               text NOT NULL,
        asset_id             uuid NOT NULL REFERENCES peo_assets(id),
        method               text NOT NULL,
        reason               text NOT NULL,
        book_value           numeric(14,2) NOT NULL DEFAULT 0,
        proceeds             numeric(14,2) NOT NULL DEFAULT 0,
        gain_loss            numeric(14,2),
        buyer                text,
        status               text NOT NULL DEFAULT 'draft',
        approval_request_id  uuid REFERENCES core_approval_requests(id),
        disposed_on          date,
        created_by           uuid NOT NULL REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_disposals_method_check CHECK (method IN
          ('sale','scrap','donation','recycle','return_to_lessor','write_off','trade_in')),
        CONSTRAINT scm_asset_disposals_status_check CHECK (status IN
          ('draft','pending_approval','approved','completed','rejected','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_disposals_number_idx ON scm_asset_disposals (organization_id, number)`);
    await q(`CREATE UNIQUE INDEX scm_asset_disposals_open_idx ON scm_asset_disposals (asset_id) WHERE status IN ('draft','pending_approval','approved')`);

    await q(`
      CREATE TABLE scm_software_licenses (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        publisher        text,
        vendor_id        uuid REFERENCES scm_vendors(id),
        license_type     text NOT NULL DEFAULT 'per_seat',
        license_key_hint text,
        total_seats      integer NOT NULL DEFAULT 1,
        cost             numeric(14,2) NOT NULL DEFAULT 0,
        currency         text NOT NULL DEFAULT 'USD',
        billing_cycle    text NOT NULL DEFAULT 'annual',
        purchase_date    date,
        start_date       date,
        expiry_date      date,
        renewal_date     date,
        auto_renew       boolean NOT NULL DEFAULT false,
        contract_id      uuid,
        po_id            uuid REFERENCES scm_purchase_orders(id),
        status           text NOT NULL DEFAULT 'active',
        notes            text,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT scm_software_licenses_type_check CHECK (license_type IN
          ('per_seat','per_device','concurrent','site','subscription','perpetual')),
        CONSTRAINT scm_software_licenses_cycle_check CHECK (billing_cycle IN ('monthly','quarterly','annual','one_time')),
        CONSTRAINT scm_software_licenses_status_check CHECK (status IN ('active','expired','cancelled')),
        CONSTRAINT scm_software_licenses_seats_check CHECK (total_seats >= 0)
      )
    `);
    await q(`CREATE INDEX scm_software_licenses_list_idx ON scm_software_licenses (workspace_id, status, expiry_date) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_license_seats (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        license_id     uuid NOT NULL REFERENCES scm_software_licenses(id),
        assignee_type  text NOT NULL DEFAULT 'employee',
        employee_id    uuid REFERENCES peo_employees(id),
        asset_id       uuid REFERENCES peo_assets(id),
        status         text NOT NULL DEFAULT 'active',
        assigned_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at     timestamptz,
        assigned_by    uuid REFERENCES core_users(id),
        revoked_by     uuid REFERENCES core_users(id),
        CONSTRAINT scm_license_seats_type_check CHECK (
          (assignee_type = 'employee' AND employee_id IS NOT NULL) OR (assignee_type = 'asset' AND asset_id IS NOT NULL)),
        CONSTRAINT scm_license_seats_status_check CHECK (status IN ('active','revoked'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_license_seats_employee_idx ON scm_license_seats (license_id, employee_id) WHERE status = 'active' AND employee_id IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX scm_license_seats_asset_idx ON scm_license_seats (license_id, asset_id) WHERE status = 'active' AND asset_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_asset_audits (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        number            text NOT NULL,
        name              text NOT NULL,
        work_location_id  uuid REFERENCES peo_locations(id),
        warehouse_id      uuid REFERENCES scm_warehouses(id),
        asset_category_id uuid REFERENCES scm_asset_categories(id),
        status            text NOT NULL DEFAULT 'in_progress',
        started_at        timestamptz NOT NULL DEFAULT now(),
        completed_at      timestamptz,
        created_by        uuid NOT NULL REFERENCES core_users(id),
        CONSTRAINT scm_asset_audits_status_check CHECK (status IN ('in_progress','completed','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_audits_number_idx ON scm_asset_audits (organization_id, number)`);

    await q(`
      CREATE TABLE scm_asset_audit_lines (
        id              uuid PRIMARY KEY,
        audit_id        uuid NOT NULL REFERENCES scm_asset_audits(id) ON DELETE CASCADE,
        asset_id        uuid NOT NULL REFERENCES peo_assets(id),
        expected_where  text,
        result          text NOT NULL DEFAULT 'pending',
        found_where     text,
        condition       text,
        scanned_at      timestamptz,
        scanned_by      uuid REFERENCES core_users(id),
        note            text,
        CONSTRAINT scm_asset_audit_lines_result_check CHECK (result IN ('pending','found','missing','mismatch')),
        CONSTRAINT scm_asset_audit_lines_key UNIQUE (audit_id, asset_id)
      )
    `);

    await q(`
      CREATE TABLE scm_asset_recoveries (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id   uuid NOT NULL REFERENCES peo_workflows(id),
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        status        text NOT NULL DEFAULT 'open',
        cleared_by    uuid REFERENCES core_users(id),
        cleared_at    timestamptz,
        notes         text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_recoveries_status_check CHECK (status IN ('open','cleared','cleared_with_exceptions','cancelled')),
        CONSTRAINT scm_asset_recoveries_workflow_key UNIQUE (workflow_id)
      )
    `);
    await q(`CREATE INDEX scm_asset_recoveries_list_idx ON scm_asset_recoveries (workspace_id, status)`);

    await q(`
      CREATE TABLE scm_asset_recovery_lines (
        id              uuid PRIMARY KEY,
        recovery_id     uuid NOT NULL REFERENCES scm_asset_recoveries(id) ON DELETE CASCADE,
        line_type       text NOT NULL,
        assignment_id   uuid REFERENCES scm_asset_assignments(id),
        license_seat_id uuid REFERENCES scm_license_seats(id),
        label           text NOT NULL,
        status          text NOT NULL DEFAULT 'pending',
        condition_in    text,
        charge_amount   numeric(14,2),
        resolved_at     timestamptz,
        resolved_by     uuid REFERENCES core_users(id),
        note            text,
        CONSTRAINT scm_asset_recovery_lines_type_check CHECK (line_type IN ('asset','license')),
        CONSTRAINT scm_asset_recovery_lines_status_check CHECK (status IN
          ('pending','returned','revoked','missing','damaged','written_off','waived'))
      )
    `);

    for (const table of [
      'scm_asset_categories',
      'scm_asset_assignments',
      'scm_asset_acknowledgements',
      'scm_asset_incidents',
      'scm_maintenance_plans',
      'scm_maintenance_orders',
      'scm_maintenance_parts',
      'scm_asset_disposals',
      'scm_software_licenses',
      'scm_license_seats',
      'scm_asset_audits',
      'scm_asset_audit_lines',
      'scm_asset_recoveries',
      'scm_asset_recovery_lines',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
    await q(`GRANT SELECT, INSERT ON scm_asset_events TO zinx_app`);
    await q(`GRANT SELECT, INSERT ON scm_asset_depreciation TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'scm_asset_recovery_lines',
      'scm_asset_recoveries',
      'scm_asset_audit_lines',
      'scm_asset_audits',
      'scm_license_seats',
      'scm_software_licenses',
      'scm_asset_disposals',
      'scm_asset_depreciation',
      'scm_maintenance_parts',
      'scm_asset_incidents',
      'scm_maintenance_orders',
      'scm_maintenance_plans',
      'scm_asset_events',
      'scm_asset_acknowledgements',
      'scm_asset_assignments',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
    await q(`DROP INDEX IF EXISTS peo_assets_qr_idx`);
    await q(`DROP INDEX IF EXISTS peo_assets_serial_idx`);
    await q(`DROP INDEX IF EXISTS peo_assets_category_idx`);
    await q(`DROP INDEX IF EXISTS peo_assets_warranty_idx`);
    await q(`DROP INDEX IF EXISTS peo_assets_assignee_idx`);
    await q(`ALTER TABLE peo_assets DROP CONSTRAINT IF EXISTS peo_assets_condition_check`);
    await q(`ALTER TABLE peo_assets DROP CONSTRAINT IF EXISTS peo_assets_depreciation_check`);
    for (const column of [
      'organization_id', 'asset_category_id', 'item_id', 'manufacturer', 'model', 'vendor_id', 'po_id', 'po_line_id',
      'grn_id', 'contract_id', 'currency', 'warranty_start', 'warranty_end', 'useful_life_months', 'depreciation_method',
      'salvage_value', 'accumulated_depreciation', 'current_value', 'depreciated_through', 'warehouse_id',
      'storage_location_id', 'work_location_id', 'physical_location', 'condition', 'assigned_department_id', 'qr_token',
      'photos', 'specifications', 'is_it_asset', 'hostname', 'mac_address', 'os_name', 'mdm_device_id', 'retired_at', 'updated_by',
    ]) {
      await q(`ALTER TABLE peo_assets DROP COLUMN IF EXISTS ${column}`);
    }
    await q(`UPDATE peo_assets SET status = 'retired' WHERE status NOT IN ('available','assigned','repair','retired','lost')`);
    await q(`ALTER TABLE peo_assets DROP CONSTRAINT IF EXISTS peo_assets_status_check`);
    await q(`ALTER TABLE peo_assets ADD CONSTRAINT peo_assets_status_check CHECK (status IN ('available','assigned','repair','retired','lost'))`);
    await q(`DROP TABLE IF EXISTS scm_asset_categories CASCADE`);
  }
}
