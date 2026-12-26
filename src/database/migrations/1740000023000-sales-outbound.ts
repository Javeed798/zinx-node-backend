import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Warehouse outbound for sales deliveries: wave → pick → pack → ship.
 * - `sls_waves` groups draft deliveries of one warehouse for a picking run.
 * - `sls_deliveries.wave_id` / `stage` track a delivery through the run ('open' when not waved).
 * - `sls_pick_tasks` are planned against the order line's reservations (one per bin and batch), so what is
 *   picked is exactly what the goods issue consumes; picking itself posts no stock movement. A line picked
 *   to zero is dropped from its delivery; its tasks stay (delivery line nulled) as the record of the short.
 * - `sls_packages` / `sls_package_lines` record how the picked goods were boxed, with weights and tracking.
 */
export class SalesOutbound1740000023000 implements MigrationInterface {
  name = 'SalesOutbound1740000023000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE sls_waves (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        warehouse_id     uuid NOT NULL REFERENCES scm_warehouses(id),
        status           text NOT NULL DEFAULT 'released',
        name             text,
        notes            text,
        carrier          text,
        assigned_to      uuid REFERENCES core_users(id),
        created_by       uuid REFERENCES core_users(id),
        picked_at        timestamptz,
        completed_at     timestamptz,
        cancelled_at     timestamptz,
        cancel_reason    text,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_waves_status_check CHECK (status IN ('released','picking','picked','completed','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_waves_number_idx ON sls_waves (workspace_id, number)`);
    await q(`CREATE INDEX sls_waves_status_idx ON sls_waves (workspace_id, status, created_at DESC)`);

    await q(`ALTER TABLE sls_deliveries ADD COLUMN wave_id uuid REFERENCES sls_waves(id)`);
    await q(`ALTER TABLE sls_deliveries ADD COLUMN stage text NOT NULL DEFAULT 'open'`);
    await q(`ALTER TABLE sls_deliveries ADD CONSTRAINT sls_deliveries_stage_check CHECK (stage IN ('open','picking','picked','packed'))`);
    await q(`CREATE INDEX sls_deliveries_wave_idx ON sls_deliveries (wave_id) WHERE wave_id IS NOT NULL`);

    await q(`
      CREATE TABLE sls_pick_tasks (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        wave_id           uuid NOT NULL REFERENCES sls_waves(id) ON DELETE CASCADE,
        delivery_id       uuid NOT NULL REFERENCES sls_deliveries(id),
        delivery_line_id  uuid REFERENCES sls_delivery_lines(id) ON DELETE SET NULL,
        order_line_id     uuid NOT NULL REFERENCES sls_order_lines(id),
        item_id           uuid NOT NULL REFERENCES scm_items(id),
        location_id       uuid REFERENCES scm_locations(id),
        batch_id          uuid REFERENCES scm_batches(id),
        reservation_id    uuid NOT NULL REFERENCES scm_reservations(id),
        seq               integer NOT NULL,
        quantity          numeric(18,4) NOT NULL,
        picked_qty        numeric(18,4) NOT NULL DEFAULT 0,
        status            text NOT NULL DEFAULT 'open',
        short_reason      text,
        picked_by         uuid REFERENCES core_users(id),
        picked_at         timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_pick_tasks_qty_check CHECK (quantity > 0 AND picked_qty >= 0 AND picked_qty <= quantity),
        CONSTRAINT sls_pick_tasks_status_check CHECK (status IN ('open','picked','short','done','cancelled'))
      )
    `);
    await q(`CREATE INDEX sls_pick_tasks_wave_idx ON sls_pick_tasks (wave_id, seq)`);
    await q(`CREATE INDEX sls_pick_tasks_delivery_idx ON sls_pick_tasks (delivery_id)`);
    await q(`CREATE INDEX sls_pick_tasks_reservation_idx ON sls_pick_tasks (reservation_id) WHERE status IN ('open','picked','short')`);

    await q(`
      CREATE TABLE sls_packages (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        delivery_id   uuid NOT NULL REFERENCES sls_deliveries(id) ON DELETE CASCADE,
        number        text NOT NULL,
        package_type  text,
        weight_kg     numeric(12,3),
        length_cm     numeric(10,2),
        width_cm      numeric(10,2),
        height_cm     numeric(10,2),
        tracking_no   text,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_packages_dims_check CHECK (coalesce(weight_kg, 0) >= 0 AND coalesce(length_cm, 0) >= 0 AND coalesce(width_cm, 0) >= 0 AND coalesce(height_cm, 0) >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_packages_number_idx ON sls_packages (workspace_id, number)`);
    await q(`CREATE INDEX sls_packages_delivery_idx ON sls_packages (delivery_id)`);
    await q(`
      CREATE TABLE sls_package_lines (
        id                uuid PRIMARY KEY,
        package_id        uuid NOT NULL REFERENCES sls_packages(id) ON DELETE CASCADE,
        delivery_line_id  uuid NOT NULL REFERENCES sls_delivery_lines(id) ON DELETE CASCADE,
        quantity          numeric(18,4) NOT NULL,
        CONSTRAINT sls_package_lines_qty_check CHECK (quantity > 0)
      )
    `);
    await q(`CREATE INDEX sls_package_lines_package_idx ON sls_package_lines (package_id)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS sls_package_lines`);
    await q(`DROP TABLE IF EXISTS sls_packages`);
    await q(`DROP TABLE IF EXISTS sls_pick_tasks`);
    await q(`ALTER TABLE sls_deliveries DROP CONSTRAINT IF EXISTS sls_deliveries_stage_check`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS stage`);
    await q(`ALTER TABLE sls_deliveries DROP COLUMN IF EXISTS wave_id`);
    await q(`DROP TABLE IF EXISTS sls_waves`);
  }
}
