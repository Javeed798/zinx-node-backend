import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkPmoOperate1740000026000 implements MigrationInterface {
  name = 'WorkPmoOperate1740000026000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS probability smallint NOT NULL DEFAULT 3`);
    await q(`ALTER TABLE prj_raid_items ADD COLUMN IF NOT EXISTS impact smallint NOT NULL DEFAULT 3`);
    await q(`
      DO $$ BEGIN
        ALTER TABLE prj_raid_items
        ADD CONSTRAINT prj_raid_probability_check CHECK (probability BETWEEN 1 AND 5);
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q(`
      DO $$ BEGIN
        ALTER TABLE prj_raid_items
        ADD CONSTRAINT prj_raid_impact_check CHECK (impact BETWEEN 1 AND 5);
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    await q(`
      CREATE TABLE prj_benefits (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        goal_id       uuid REFERENCES prj_goals(id),
        name          text NOT NULL,
        metric        text NOT NULL,
        unit          text,
        baseline      numeric(14,2),
        target        numeric(14,2),
        actual        numeric(14,2),
        status        text NOT NULL DEFAULT 'planned',
        due_on        date,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_benefit_status_check CHECK (status IN ('planned', 'tracking', 'realized', 'missed')),
        CONSTRAINT prj_benefit_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_benefits_project_idx ON prj_benefits (project_id)`);

    await q(`
      CREATE TABLE prj_closeouts (
        project_id     uuid PRIMARY KEY REFERENCES prj_projects(id),
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        status         text NOT NULL DEFAULT 'open',
        handover       text,
        closed_by      uuid REFERENCES core_users(id),
        closed_at      timestamptz,
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_closeout_status_check CHECK (status IN ('open', 'ready', 'closed'))
      )
    `);

    await q(`
      CREATE TABLE prj_watchlist (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        kind          text NOT NULL,
        target_id     uuid NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_watch_kind_check CHECK (kind IN ('project', 'task')),
        CONSTRAINT prj_watch_unique UNIQUE (workspace_id, user_id, kind, target_id)
      )
    `);

    await q(`
      CREATE TABLE prj_task_scores (
        task_id            uuid PRIMARY KEY REFERENCES prj_tasks(id),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        project_id         uuid NOT NULL REFERENCES prj_projects(id),
        business_value     smallint NOT NULL DEFAULT 1,
        time_criticality   smallint NOT NULL DEFAULT 1,
        risk_reduction     smallint NOT NULL DEFAULT 1,
        job_size           smallint NOT NULL DEFAULT 1,
        updated_by         uuid REFERENCES core_users(id),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_score_value_check CHECK (business_value BETWEEN 1 AND 10),
        CONSTRAINT prj_score_time_check CHECK (time_criticality BETWEEN 1 AND 10),
        CONSTRAINT prj_score_risk_check CHECK (risk_reduction BETWEEN 1 AND 10),
        CONSTRAINT prj_score_size_check CHECK (job_size BETWEEN 1 AND 10)
      )
    `);

    await q(`
      CREATE TABLE prj_cross_deps (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        from_project_id  uuid NOT NULL REFERENCES prj_projects(id),
        to_project_id    uuid NOT NULL REFERENCES prj_projects(id),
        from_task_id     uuid REFERENCES prj_tasks(id),
        to_task_id       uuid REFERENCES prj_tasks(id),
        note             text,
        status           text NOT NULL DEFAULT 'open',
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_cross_status_check CHECK (status IN ('open', 'cleared')),
        CONSTRAINT prj_cross_projects_check CHECK (from_project_id <> to_project_id)
      )
    `);

    await q(`
      CREATE TABLE prj_holidays (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        holiday_on    date NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_holiday_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
        CONSTRAINT prj_holiday_unique UNIQUE (workspace_id, holiday_on)
      )
    `);

    for (const table of [
      'prj_benefits',
      'prj_closeouts',
      'prj_watchlist',
      'prj_task_scores',
      'prj_cross_deps',
      'prj_holidays',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_holidays`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_cross_deps`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_task_scores`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_watchlist`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_closeouts`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_benefits`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP CONSTRAINT IF EXISTS prj_raid_impact_check`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP CONSTRAINT IF EXISTS prj_raid_probability_check`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS impact`);
    await queryRunner.query(`ALTER TABLE prj_raid_items DROP COLUMN IF EXISTS probability`);
  }
}
