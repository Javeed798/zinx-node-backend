import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Warehouse task queue and zone picking.
 * - Zones are the existing `scm_locations` of kind 'zone'; a bin belongs to its nearest zone ancestor.
 * - `scm_zone_operators` says who works which zone (an operator with no zones works the whole warehouse).
 * - `scm_warehouse_tasks` is the queue of bin-to-bin work: putaway from receiving bays, pick-face
 *   replenishment and manual moves. Completing a task posts the move through the stock ledger; the
 *   task itself never changes stock. One active task per source position keeps generation idempotent.
 * - `scm_bin_replenishment_rules` keep a pick bin between min and max from reserve bins in the same warehouse.
 * - Sales wave pick tasks stay in `sls_pick_tasks`; they gain an assignee so zone pickers can claim them.
 */
export class WarehouseTasks1740000023200 implements MigrationInterface {
  name = 'WarehouseTasks1740000023200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_zone_operators (
        zone_id       uuid NOT NULL REFERENCES scm_locations(id) ON DELETE CASCADE,
        user_id       uuid NOT NULL REFERENCES core_users(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (zone_id, user_id)
      )
    `);
    await q(`CREATE INDEX scm_zone_operators_user_idx ON scm_zone_operators (workspace_id, user_id)`);

    await q(`
      CREATE TABLE scm_bin_replenishment_rules (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        warehouse_id      uuid NOT NULL REFERENCES scm_warehouses(id),
        item_id           uuid NOT NULL REFERENCES scm_items(id),
        location_id       uuid NOT NULL REFERENCES scm_locations(id),
        min_qty           numeric(18,4) NOT NULL,
        max_qty           numeric(18,4) NOT NULL,
        priority          integer NOT NULL DEFAULT 2,
        is_active         boolean NOT NULL DEFAULT true,
        last_triggered_at timestamptz,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_bin_repl_qty_check CHECK (min_qty >= 0 AND max_qty > min_qty),
        CONSTRAINT scm_bin_repl_priority_check CHECK (priority BETWEEN 1 AND 4)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_bin_repl_bin_item_idx ON scm_bin_replenishment_rules (location_id, item_id)`);
    await q(`CREATE INDEX scm_bin_repl_wh_idx ON scm_bin_replenishment_rules (workspace_id, warehouse_id) WHERE is_active`);

    await q(`
      CREATE TABLE scm_warehouse_tasks (
        id                uuid PRIMARY KEY,
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        number            text NOT NULL,
        warehouse_id      uuid NOT NULL REFERENCES scm_warehouses(id),
        zone_id           uuid REFERENCES scm_locations(id),
        kind              text NOT NULL,
        status            text NOT NULL DEFAULT 'open',
        priority          integer NOT NULL DEFAULT 3,
        item_id           uuid NOT NULL REFERENCES scm_items(id),
        batch_id          uuid REFERENCES scm_batches(id),
        from_location_id  uuid REFERENCES scm_locations(id),
        to_location_id    uuid REFERENCES scm_locations(id),
        quantity          numeric(18,4) NOT NULL,
        done_qty          numeric(18,4) NOT NULL DEFAULT 0,
        source_type       text NOT NULL DEFAULT 'manual',
        source_id         uuid,
        source_ref        text,
        assigned_to       uuid REFERENCES core_users(id),
        assigned_at       timestamptz,
        started_at        timestamptz,
        completed_at      timestamptz,
        completed_by      uuid REFERENCES core_users(id),
        short_reason      text,
        cancelled_at      timestamptz,
        cancel_reason     text,
        due_at            timestamptz,
        notes             text,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_wh_tasks_kind_check CHECK (kind IN ('putaway','replenish','move')),
        CONSTRAINT scm_wh_tasks_status_check CHECK (status IN ('open','assigned','in_progress','done','cancelled')),
        CONSTRAINT scm_wh_tasks_priority_check CHECK (priority BETWEEN 1 AND 4),
        CONSTRAINT scm_wh_tasks_source_check CHECK (source_type IN ('receipt','bin_rule','manual')),
        CONSTRAINT scm_wh_tasks_qty_check CHECK (quantity > 0 AND done_qty >= 0 AND done_qty <= quantity),
        CONSTRAINT scm_wh_tasks_bins_check CHECK (from_location_id IS DISTINCT FROM to_location_id)
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_wh_tasks_number_idx ON scm_warehouse_tasks (organization_id, number)`);
    await q(`CREATE INDEX scm_wh_tasks_queue_idx ON scm_warehouse_tasks (workspace_id, warehouse_id, status, priority, created_at) WHERE status IN ('open','assigned','in_progress')`);
    await q(`CREATE INDEX scm_wh_tasks_assignee_idx ON scm_warehouse_tasks (assigned_to) WHERE status IN ('assigned','in_progress')`);
    // Generation is idempotent: at most one live task per stock position and kind.
    await q(`
      CREATE UNIQUE INDEX scm_wh_tasks_live_position_idx ON scm_warehouse_tasks
        (kind, item_id, coalesce(from_location_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(batch_id, '00000000-0000-0000-0000-000000000000'::uuid),
         coalesce(to_location_id, '00000000-0000-0000-0000-000000000000'::uuid))
        WHERE status IN ('open','assigned','in_progress') AND source_type <> 'manual'
    `);

    await q(`ALTER TABLE sls_pick_tasks ADD COLUMN assigned_to uuid REFERENCES core_users(id)`);
    await q(`ALTER TABLE sls_pick_tasks ADD COLUMN assigned_at timestamptz`);
    await q(`CREATE INDEX sls_pick_tasks_assignee_idx ON sls_pick_tasks (assigned_to) WHERE assigned_to IS NOT NULL AND status = 'open'`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS sls_pick_tasks_assignee_idx`);
    await q(`ALTER TABLE sls_pick_tasks DROP COLUMN IF EXISTS assigned_at`);
    await q(`ALTER TABLE sls_pick_tasks DROP COLUMN IF EXISTS assigned_to`);
    await q(`DROP TABLE IF EXISTS scm_warehouse_tasks`);
    await q(`DROP TABLE IF EXISTS scm_bin_replenishment_rules`);
    await q(`DROP TABLE IF EXISTS scm_zone_operators`);
  }
}
