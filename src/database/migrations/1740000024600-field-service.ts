import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Field Service (`fsm`): on-site work orders dispatched to technicians, optionally
 * raised from a service ticket or a supply asset.
 */
export class FieldService1740000024600 implements MigrationInterface {
  name = 'FieldService1740000024600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls','fsm','apt'))
    `);
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, p.key, 'standard' FROM core_workspaces w
      CROSS JOIN (VALUES ('fsm'), ('apt')) AS p(key)
       WHERE EXISTS (SELECT 1 FROM core_workspace_products x WHERE x.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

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
        site_name         text,
        site_address      text,
        scheduled_start   timestamptz,
        scheduled_end     timestamptz,
        dispatched_at     timestamptz,
        checked_in_at     timestamptz,
        completed_at      timestamptz,
        cancelled_at      timestamptz,
        resolution        text,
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

    await q(`
      CREATE TABLE fsm_work_order_events (
        id              uuid PRIMARY KEY,
        work_order_id   uuid NOT NULL REFERENCES fsm_work_orders(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        kind            text NOT NULL,
        body            text,
        data            jsonb NOT NULL DEFAULT '{}',
        author_id       uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fsm_work_order_events_kind_check CHECK (kind IN ('note','status','assignment','schedule','check_in'))
      )
    `);
    await q(`CREATE INDEX fsm_work_order_events_order_idx ON fsm_work_order_events (work_order_id, created_at)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fsm_technicians, fsm_work_orders, fsm_work_order_events TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fsm_work_order_events`);
    await q(`DROP TABLE IF EXISTS fsm_work_orders`);
    await q(`DROP TABLE IF EXISTS fsm_technicians`);
    await q(`
      ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check
    `);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls'))
    `);
  }
}
