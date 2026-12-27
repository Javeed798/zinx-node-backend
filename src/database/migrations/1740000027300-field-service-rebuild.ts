import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 5: rebuild field service inside the Service product — technicians,
 * work orders, technician check-in, warranties, service contracts, and
 * meter / condition-based maintenance on supply assets.
 */
export class FieldServiceRebuild1740000027300 implements MigrationInterface {
  name = 'FieldServiceRebuild1740000027300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fsm_technicians (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        user_id         uuid NOT NULL REFERENCES core_users(id),
        skills          text[] NOT NULL DEFAULT '{}',
        region          text,
        phone           text,
        is_active       boolean NOT NULL DEFAULT true,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX fsm_technicians_user_idx ON fsm_technicians (workspace_id, user_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wty_contracts (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        name            text NOT NULL,
        company_id      uuid REFERENCES crm_companies(id),
        starts_on       date,
        ends_on         date,
        visits_included integer NOT NULL DEFAULT 0,
        visits_used     integer NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'active',
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT wty_contracts_status_check CHECK (status IN ('draft','active','expired','cancelled')),
        CONSTRAINT wty_contracts_visits_check CHECK (visits_included >= 0 AND visits_used >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX wty_contracts_number_idx ON wty_contracts (workspace_id, number)`);
    await q(`CREATE INDEX wty_contracts_company_idx ON wty_contracts (workspace_id, company_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wty_records (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        serial          text NOT NULL,
        product_name    text NOT NULL,
        company_id      uuid REFERENCES crm_companies(id),
        asset_id        uuid REFERENCES peo_assets(id),
        contract_id     uuid REFERENCES wty_contracts(id),
        customer_email  text,
        starts_on       date,
        ends_on         date,
        status          text NOT NULL DEFAULT 'active',
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT wty_records_status_check CHECK (status IN ('active','expired','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX wty_records_number_idx ON wty_records (workspace_id, number)`);
    await q(`CREATE UNIQUE INDEX wty_records_serial_idx ON wty_records (workspace_id, lower(serial)) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX wty_records_company_idx ON wty_records (workspace_id, company_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wty_claims (
        id              uuid PRIMARY KEY,
        record_id       uuid NOT NULL REFERENCES wty_records(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        description     text NOT NULL,
        status          text NOT NULL DEFAULT 'open',
        ticket_id       uuid REFERENCES svc_tickets(id),
        work_order_id   uuid,
        resolution      text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wty_claims_status_check CHECK (status IN ('open','approved','rejected','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX wty_claims_number_idx ON wty_claims (workspace_id, number)`);
    await q(`CREATE INDEX wty_claims_record_idx ON wty_claims (record_id, created_at)`);

    await q(`
      CREATE TABLE fsm_work_orders (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        number            text NOT NULL,
        subject           text NOT NULL,
        description       text,
        status            text NOT NULL DEFAULT 'draft',
        priority          text NOT NULL DEFAULT 'normal',
        company_id        uuid REFERENCES crm_companies(id),
        ticket_id         uuid REFERENCES svc_tickets(id),
        asset_id          uuid REFERENCES peo_assets(id),
        technician_id     uuid REFERENCES fsm_technicians(id),
        contract_id       uuid REFERENCES wty_contracts(id),
        warranty_claim_id uuid REFERENCES wty_claims(id),
        site_name         text,
        site_address      text,
        scheduled_start   timestamptz,
        scheduled_end     timestamptz,
        dispatched_at     timestamptz,
        checked_in_at     timestamptz,
        check_in_lat      numeric(10,7),
        check_in_lng      numeric(10,7),
        completed_at      timestamptz,
        cancelled_at      timestamptz,
        resolution        text,
        signature_name    text,
        parts_note        text,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT fsm_work_orders_status_check CHECK (status IN ('draft','scheduled','dispatched','in_progress','completed','cancelled')),
        CONSTRAINT fsm_work_orders_priority_check CHECK (priority IN ('low','normal','high','urgent'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fsm_work_orders_number_idx ON fsm_work_orders (workspace_id, number)`);
    await q(`CREATE INDEX fsm_work_orders_queue_idx ON fsm_work_orders (workspace_id, status, scheduled_start) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX fsm_work_orders_tech_idx ON fsm_work_orders (technician_id, scheduled_start) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX fsm_work_orders_ticket_idx ON fsm_work_orders (ticket_id) WHERE ticket_id IS NOT NULL AND deleted_at IS NULL`);

    await q(`ALTER TABLE wty_claims ADD CONSTRAINT wty_claims_work_order_fk FOREIGN KEY (work_order_id) REFERENCES fsm_work_orders(id)`);

    await q(`
      CREATE TABLE fsm_work_order_events (
        id              uuid PRIMARY KEY,
        work_order_id   uuid NOT NULL REFERENCES fsm_work_orders(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        kind            text NOT NULL,
        body            text,
        data            jsonb NOT NULL DEFAULT '{}',
        client_id       text,
        author_id       uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fsm_work_order_events_kind_check CHECK (kind IN ('note','status','assignment','schedule','check_in','complete','dispatch','sync'))
      )
    `);
    await q(`CREATE INDEX fsm_work_order_events_order_idx ON fsm_work_order_events (work_order_id, created_at)`);
    await q(`CREATE UNIQUE INDEX fsm_work_order_events_client_idx ON fsm_work_order_events (workspace_id, client_id) WHERE client_id IS NOT NULL`);

    await q(`
      CREATE TABLE scm_asset_meters (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id        uuid NOT NULL REFERENCES peo_assets(id),
        name            text NOT NULL,
        unit            text NOT NULL DEFAULT 'units',
        current_value   numeric(18,4) NOT NULL DEFAULT 0,
        warn_at         numeric(18,4),
        critical_at     numeric(18,4),
        last_read_at    timestamptz,
        is_active       boolean NOT NULL DEFAULT true,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_asset_meters_threshold_check CHECK (
          warn_at IS NULL OR critical_at IS NULL OR warn_at <= critical_at
        )
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_asset_meters_name_idx ON scm_asset_meters (workspace_id, asset_id, lower(name))`);
    await q(`CREATE INDEX scm_asset_meters_asset_idx ON scm_asset_meters (workspace_id, asset_id)`);

    await q(`
      CREATE TABLE scm_asset_meter_readings (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        meter_id        uuid NOT NULL REFERENCES scm_asset_meters(id) ON DELETE CASCADE,
        asset_id        uuid NOT NULL REFERENCES peo_assets(id),
        value           numeric(18,4) NOT NULL,
        recorded_at     timestamptz NOT NULL DEFAULT now(),
        recorded_by     uuid REFERENCES core_users(id),
        note            text
      )
    `);
    await q(`CREATE INDEX scm_asset_meter_readings_meter_idx ON scm_asset_meter_readings (meter_id, recorded_at DESC)`);

    await q(`
      ALTER TABLE scm_maintenance_plans
        ADD COLUMN IF NOT EXISTS meter_id uuid REFERENCES scm_asset_meters(id),
        ADD COLUMN IF NOT EXISTS meter_interval numeric(18,4),
        ADD COLUMN IF NOT EXISTS last_done_reading numeric(18,4)
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            fsm_technicians, fsm_work_orders, fsm_work_order_events,
            wty_contracts, wty_records, wty_claims,
            scm_asset_meters, scm_asset_meter_readings
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE scm_maintenance_plans DROP COLUMN IF EXISTS last_done_reading`);
    await q(`ALTER TABLE scm_maintenance_plans DROP COLUMN IF EXISTS meter_interval`);
    await q(`ALTER TABLE scm_maintenance_plans DROP COLUMN IF EXISTS meter_id`);
    await q(`DROP TABLE IF EXISTS scm_asset_meter_readings`);
    await q(`DROP TABLE IF EXISTS scm_asset_meters`);
    await q(`ALTER TABLE wty_claims DROP CONSTRAINT IF EXISTS wty_claims_work_order_fk`);
    await q(`DROP TABLE IF EXISTS fsm_work_order_events`);
    await q(`DROP TABLE IF EXISTS fsm_work_orders`);
    await q(`DROP TABLE IF EXISTS wty_claims`);
    await q(`DROP TABLE IF EXISTS wty_records`);
    await q(`DROP TABLE IF EXISTS wty_contracts`);
    await q(`DROP TABLE IF EXISTS fsm_technicians`);
  }
}
