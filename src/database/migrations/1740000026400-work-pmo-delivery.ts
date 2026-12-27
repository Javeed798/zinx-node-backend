import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkPmoDelivery1740000026400 implements MigrationInterface {
  name = 'WorkPmoDelivery1740000026400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS response_strategy text`);
    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS residual_probability smallint`);
    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS residual_impact smallint`);
    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS response_note text`);
    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS sla_due_on date`);
    await q(`
      DO $$ BEGIN
        ALTER TABLE prj_raid_items
        ADD CONSTRAINT prj_raid_response_check
        CHECK (response_strategy IS NULL OR response_strategy IN ('avoid', 'mitigate', 'transfer', 'accept'));
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q(`
      DO $$ BEGIN
        ALTER TABLE prj_raid_items
        ADD CONSTRAINT prj_raid_residual_p_check
        CHECK (residual_probability IS NULL OR residual_probability BETWEEN 1 AND 5);
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q(`
      DO $$ BEGIN
        ALTER TABLE prj_raid_items
        ADD CONSTRAINT prj_raid_residual_i_check
        CHECK (residual_impact IS NULL OR residual_impact BETWEEN 1 AND 5);
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    await q(`
      CREATE TABLE prj_sla_rules (
        workspace_id    uuid PRIMARY KEY REFERENCES core_workspaces(id),
        critical_days   integer NOT NULL DEFAULT 3,
        high_days       integer NOT NULL DEFAULT 7,
        medium_days     integer NOT NULL DEFAULT 14,
        low_days        integer NOT NULL DEFAULT 21,
        updated_by      uuid REFERENCES core_users(id),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_sla_days_check CHECK (
          critical_days BETWEEN 1 AND 90 AND high_days BETWEEN 1 AND 90
          AND medium_days BETWEEN 1 AND 180 AND low_days BETWEEN 1 AND 180
        )
      )
    `);

    await q(`
      CREATE TABLE prj_freeze_windows (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid REFERENCES prj_projects(id),
        name          text NOT NULL,
        starts_on     date NOT NULL,
        ends_on       date NOT NULL,
        reason        text,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_freeze_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180),
        CONSTRAINT prj_freeze_range_check CHECK (ends_on >= starts_on)
      )
    `);
    await q(`CREATE INDEX prj_freeze_workspace_idx ON prj_freeze_windows (workspace_id, starts_on, ends_on)`);

    await q(`
      CREATE TABLE prj_escalations (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        project_id     uuid NOT NULL REFERENCES prj_projects(id),
        raid_id        uuid REFERENCES prj_raid_items(id),
        title          text NOT NULL,
        reason         text,
        status         text NOT NULL DEFAULT 'open',
        owner_user_id  uuid REFERENCES core_users(id),
        due_on         date,
        raised_by      uuid NOT NULL REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        resolved_at    timestamptz,
        CONSTRAINT prj_escalation_status_check CHECK (status IN ('open', 'acked', 'resolved')),
        CONSTRAINT prj_escalation_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_escalations_workspace_idx ON prj_escalations (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE prj_cutovers (
        project_id        uuid PRIMARY KEY REFERENCES prj_projects(id),
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        go_live_on        date,
        hypercare_until   date,
        freeze_starts_on  date,
        status            text NOT NULL DEFAULT 'planned',
        rollback_plan     text,
        notes             text,
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_cutover_status_check CHECK (status IN ('planned', 'ready', 'live', 'hypercare', 'done'))
      )
    `);

    await q(`
      CREATE TABLE prj_cutover_steps (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        project_id     uuid NOT NULL REFERENCES prj_projects(id),
        title          text NOT NULL,
        kind           text NOT NULL DEFAULT 'prep',
        owner_user_id  uuid REFERENCES core_users(id),
        due_on         date,
        status         text NOT NULL DEFAULT 'open',
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_cutover_step_kind_check CHECK (kind IN ('prep', 'golive', 'rollback', 'hypercare')),
        CONSTRAINT prj_cutover_step_status_check CHECK (status IN ('open', 'done')),
        CONSTRAINT prj_cutover_step_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_cutover_steps_project_idx ON prj_cutover_steps (project_id, created_at)`);

    await q(`
      CREATE TABLE prj_company_links (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        kind          text NOT NULL,
        target_id     uuid NOT NULL,
        note          text,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_company_kind_check CHECK (kind IN ('deal', 'invoice', 'ticket', 'leave')),
        CONSTRAINT prj_company_unique UNIQUE (project_id, kind, target_id)
      )
    `);
    await q(`CREATE INDEX prj_company_links_project_idx ON prj_company_links (project_id)`);

    await q(`
      CREATE TABLE prj_resource_requests (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        project_id     uuid NOT NULL REFERENCES prj_projects(id),
        user_id        uuid NOT NULL REFERENCES core_users(id),
        hours          numeric(8,2) NOT NULL,
        start_on       date,
        end_on         date,
        reason         text,
        status         text NOT NULL DEFAULT 'pending',
        requested_by   uuid NOT NULL REFERENCES core_users(id),
        decided_by     uuid REFERENCES core_users(id),
        decided_at     timestamptz,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_resource_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
        CONSTRAINT prj_resource_hours_check CHECK (hours > 0)
      )
    `);
    await q(`CREATE INDEX prj_resource_workspace_idx ON prj_resource_requests (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE prj_quality_items (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        task_id       uuid REFERENCES prj_tasks(id),
        title         text NOT NULL,
        kind          text NOT NULL DEFAULT 'check',
        severity      text NOT NULL DEFAULT 'medium',
        status        text NOT NULL DEFAULT 'open',
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_quality_kind_check CHECK (kind IN ('check', 'defect')),
        CONSTRAINT prj_quality_severity_check CHECK (severity IN ('low', 'medium', 'high', 'critical')),
        CONSTRAINT prj_quality_status_check CHECK (status IN ('open', 'passed', 'failed')),
        CONSTRAINT prj_quality_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_quality_project_idx ON prj_quality_items (project_id, created_at DESC)`);

    for (const table of [
      'prj_sla_rules',
      'prj_freeze_windows',
      'prj_escalations',
      'prj_cutovers',
      'prj_cutover_steps',
      'prj_company_links',
      'prj_resource_requests',
      'prj_quality_items',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_quality_items`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_resource_requests`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_company_links`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_cutover_steps`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_cutovers`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_escalations`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_freeze_windows`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_sla_rules`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP CONSTRAINT IF EXISTS prj_raid_residual_i_check`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP CONSTRAINT IF EXISTS prj_raid_residual_p_check`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP CONSTRAINT IF EXISTS prj_raid_response_check`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS sla_due_on`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS response_note`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS residual_impact`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS residual_probability`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS response_strategy`);
  }
}
