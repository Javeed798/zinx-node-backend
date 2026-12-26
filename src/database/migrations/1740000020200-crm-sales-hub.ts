import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Sales hub: forecast categories, stage aging, sequences (cadences), goals / quotas. */
export class CrmSalesHub1740000020200 implements MigrationInterface {
  name = 'CrmSalesHub1740000020200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE crm_deals
        ADD COLUMN IF NOT EXISTS forecast_category text NOT NULL DEFAULT 'pipeline',
        ADD COLUMN IF NOT EXISTS next_step text,
        ADD COLUMN IF NOT EXISTS stage_entered_at timestamptz NOT NULL DEFAULT now()
    `);
    await q(`UPDATE crm_deals SET stage_entered_at = updated_at`);
    await q(`
      ALTER TABLE crm_deals
        ADD CONSTRAINT crm_deals_forecast_category_check
        CHECK (forecast_category IN ('pipeline','best_case','commit','omitted'))
    `);

    await q(`ALTER TABLE crm_activities DROP CONSTRAINT IF EXISTS crm_activities_kind_check`);
    await q(`
      ALTER TABLE crm_activities
        ADD CONSTRAINT crm_activities_kind_check CHECK (kind IN ('task','call','meeting','note','email'))
    `);

    await q(`
      CREATE TABLE crm_sequences (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        description     text,
        target          text NOT NULL DEFAULT 'lead',
        status          text NOT NULL DEFAULT 'active',
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_sequences_target_check CHECK (target IN ('lead','contact','deal')),
        CONSTRAINT crm_sequences_status_check CHECK (status IN ('active','paused'))
      )
    `);

    await q(`
      CREATE TABLE crm_sequence_steps (
        id              uuid PRIMARY KEY,
        sequence_id     uuid NOT NULL REFERENCES crm_sequences(id) ON DELETE CASCADE,
        sort_order      int NOT NULL,
        kind            text NOT NULL,
        title           text NOT NULL,
        instructions    text,
        delay_days      int NOT NULL DEFAULT 0,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_sequence_steps_kind_check CHECK (kind IN ('email','call','task','meeting','linkedin'))
      )
    `);

    await q(`
      CREATE TABLE crm_sequence_enrollments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        sequence_id     uuid NOT NULL REFERENCES crm_sequences(id),
        lead_id         uuid REFERENCES crm_leads(id),
        contact_id      uuid REFERENCES crm_contacts(id),
        deal_id         uuid REFERENCES crm_deals(id),
        owner_user_id   uuid REFERENCES core_users(id),
        current_step    int NOT NULL DEFAULT 0,
        next_due_at     timestamptz,
        status          text NOT NULL DEFAULT 'active',
        completed_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_sequence_enrollments_status_check CHECK (status IN ('active','completed','exited')),
        CONSTRAINT crm_sequence_enrollments_target_check CHECK (
          (lead_id IS NOT NULL)::int + (contact_id IS NOT NULL)::int + (deal_id IS NOT NULL)::int = 1
        )
      )
    `);

    await q(`
      CREATE TABLE crm_sales_goals (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        owner_user_id   uuid REFERENCES core_users(id),
        metric          text NOT NULL DEFAULT 'revenue',
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        target          numeric(14,2) NOT NULL,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_sales_goals_metric_check CHECK (metric IN ('revenue','deals_won','activities','leads_converted')),
        CONSTRAINT crm_sales_goals_period_check CHECK (period_end >= period_start)
      )
    `);

    await q(
      `CREATE INDEX crm_sequence_enrollments_due_idx ON crm_sequence_enrollments (workspace_id, status, next_due_at)`,
    );
    await q(`CREATE INDEX crm_sequence_steps_sequence_idx ON crm_sequence_steps (sequence_id, sort_order)`);
    await q(
      `CREATE INDEX crm_sales_goals_period_idx ON crm_sales_goals (workspace_id, period_start, period_end) WHERE deleted_at IS NULL`,
    );
    await q(
      `CREATE INDEX crm_activities_deal_recent_idx ON crm_activities (deal_id, updated_at DESC) WHERE deleted_at IS NULL`,
    );

    await q(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON crm_sequences, crm_sequence_steps, crm_sequence_enrollments, crm_sales_goals TO zinx_app`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS crm_sales_goals`);
    await q(`DROP TABLE IF EXISTS crm_sequence_enrollments`);
    await q(`DROP TABLE IF EXISTS crm_sequence_steps`);
    await q(`DROP TABLE IF EXISTS crm_sequences`);
    await q(`DROP INDEX IF EXISTS crm_activities_deal_recent_idx`);
    await q(`ALTER TABLE crm_activities DROP CONSTRAINT IF EXISTS crm_activities_kind_check`);
    await q(`
      ALTER TABLE crm_activities
        ADD CONSTRAINT crm_activities_kind_check CHECK (kind IN ('task','call','meeting','note'))
    `);
    await q(`ALTER TABLE crm_deals DROP CONSTRAINT IF EXISTS crm_deals_forecast_category_check`);
    await q(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS forecast_category`);
    await q(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS next_step`);
    await q(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS stage_entered_at`);
  }
}
