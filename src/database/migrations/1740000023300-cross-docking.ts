import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cross-docking: stock that lands in a receiving bay goes straight to an outbound staging bin for demand that is
 * already waiting (sales backorders, open internal requisitions) instead of being put away and picked again.
 * - `scm_cross_dock_settings` per warehouse: on/off, the staging bin, which demand counts and how far ahead.
 * - The physical move is a warehouse task of kind 'cross_dock' (bay -> staging), worked from the task queue.
 * - `scm_cross_dock_allocations` says which demand lines a task is for, in serving order. Nothing is reserved
 *   until the task is completed; completion reserves what was actually moved from the staging bin, in order.
 */
export class CrossDocking1740000023300 implements MigrationInterface {
  name = 'CrossDocking1740000023300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_cross_dock_settings (
        warehouse_id         uuid PRIMARY KEY REFERENCES scm_warehouses(id) ON DELETE CASCADE,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        is_enabled           boolean NOT NULL DEFAULT false,
        staging_location_id  uuid REFERENCES scm_locations(id),
        demand_types         text[] NOT NULL DEFAULT '{sales_order,requisition}',
        horizon_days         int NOT NULL DEFAULT 7,
        auto_plan            boolean NOT NULL DEFAULT false,
        take_over_putaway    boolean NOT NULL DEFAULT true,
        updated_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_xdock_settings_horizon_check CHECK (horizon_days BETWEEN 0 AND 365),
        CONSTRAINT scm_xdock_settings_demand_check CHECK (demand_types <@ ARRAY['sales_order','requisition']::text[]),
        CONSTRAINT scm_xdock_settings_staging_check CHECK (NOT is_enabled OR staging_location_id IS NOT NULL)
      )
    `);
    await q(`CREATE INDEX scm_xdock_settings_ws_idx ON scm_cross_dock_settings (workspace_id)`);

    await q(`ALTER TABLE scm_warehouse_tasks DROP CONSTRAINT scm_wh_tasks_kind_check`);
    await q(`ALTER TABLE scm_warehouse_tasks ADD CONSTRAINT scm_wh_tasks_kind_check CHECK (kind IN ('putaway','replenish','move','cross_dock'))`);
    await q(`ALTER TABLE scm_warehouse_tasks DROP CONSTRAINT scm_wh_tasks_source_check`);
    await q(`ALTER TABLE scm_warehouse_tasks ADD CONSTRAINT scm_wh_tasks_source_check CHECK (source_type IN ('receipt','bin_rule','manual','cross_dock'))`);

    await q(`
      CREATE TABLE scm_cross_dock_allocations (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        task_id         uuid NOT NULL REFERENCES scm_warehouse_tasks(id) ON DELETE CASCADE,
        seq             int NOT NULL,
        demand_type     text NOT NULL,
        demand_id       uuid NOT NULL,
        demand_line_id  uuid NOT NULL,
        demand_ref      text NOT NULL,
        item_id         uuid NOT NULL REFERENCES scm_items(id),
        planned_qty     numeric(18,4) NOT NULL,
        served_qty      numeric(18,4) NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'planned',
        due_date        date,
        note            text,
        served_at       timestamptz,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_xdock_alloc_type_check CHECK (demand_type IN ('sales_order','requisition')),
        CONSTRAINT scm_xdock_alloc_status_check CHECK (status IN ('planned','served','partial','unserved','cancelled')),
        CONSTRAINT scm_xdock_alloc_qty_check CHECK (planned_qty > 0 AND served_qty >= 0 AND served_qty <= planned_qty)
      )
    `);
    await q(`CREATE INDEX scm_xdock_alloc_task_idx ON scm_cross_dock_allocations (task_id, seq)`);
    // A demand line is planned onto at most one live cross-dock at a time.
    await q(`CREATE UNIQUE INDEX scm_xdock_alloc_live_line_idx ON scm_cross_dock_allocations (demand_type, demand_line_id) WHERE status = 'planned'`);
    await q(`CREATE INDEX scm_xdock_alloc_history_idx ON scm_cross_dock_allocations (workspace_id, created_at DESC)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS scm_cross_dock_allocations`);
    await q(`DELETE FROM scm_warehouse_tasks WHERE kind = 'cross_dock'`);
    await q(`ALTER TABLE scm_warehouse_tasks DROP CONSTRAINT scm_wh_tasks_source_check`);
    await q(`ALTER TABLE scm_warehouse_tasks ADD CONSTRAINT scm_wh_tasks_source_check CHECK (source_type IN ('receipt','bin_rule','manual'))`);
    await q(`ALTER TABLE scm_warehouse_tasks DROP CONSTRAINT scm_wh_tasks_kind_check`);
    await q(`ALTER TABLE scm_warehouse_tasks ADD CONSTRAINT scm_wh_tasks_kind_check CHECK (kind IN ('putaway','replenish','move'))`);
    await q(`DROP TABLE IF EXISTS scm_cross_dock_settings`);
  }
}
