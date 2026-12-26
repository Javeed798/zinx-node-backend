import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkPlanning1740000025500 implements MigrationInterface {
  name = 'WorkPlanning1740000025500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE prj_intake_submissions ADD COLUMN IF NOT EXISTS triage_status text NOT NULL DEFAULT 'new'`);
    await q(`
      ALTER TABLE prj_intake_submissions
        DROP CONSTRAINT IF EXISTS prj_intake_submissions_triage_check
    `);
    await q(`
      ALTER TABLE prj_intake_submissions
        ADD CONSTRAINT prj_intake_submissions_triage_check
        CHECK (triage_status IN ('new', 'accepted', 'declined'))
    `);

    await q(`
      CREATE TABLE prj_goals (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name         text NOT NULL,
        description  text,
        status       text NOT NULL DEFAULT 'active',
        target_on    date,
        owner_user_id uuid REFERENCES core_users(id),
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz,
        CONSTRAINT prj_goals_status_check CHECK (status IN ('planned', 'active', 'done', 'cancelled')),
        CONSTRAINT prj_goals_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180)
      )
    `);

    await q(`
      CREATE TABLE prj_goal_projects (
        goal_id    uuid NOT NULL REFERENCES prj_goals(id) ON DELETE CASCADE,
        project_id uuid NOT NULL REFERENCES prj_projects(id) ON DELETE CASCADE,
        PRIMARY KEY (goal_id, project_id)
      )
    `);

    await q(`
      CREATE TABLE prj_portfolios (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name         text NOT NULL,
        description  text,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz,
        CONSTRAINT prj_portfolios_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180)
      )
    `);

    await q(`
      CREATE TABLE prj_portfolio_projects (
        portfolio_id uuid NOT NULL REFERENCES prj_portfolios(id) ON DELETE CASCADE,
        project_id   uuid NOT NULL REFERENCES prj_projects(id) ON DELETE CASCADE,
        PRIMARY KEY (portfolio_id, project_id)
      )
    `);

    await q(`
      CREATE TABLE prj_task_timers (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid NOT NULL REFERENCES prj_projects(id) ON DELETE CASCADE,
        task_id      uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        user_id      uuid NOT NULL REFERENCES core_users(id),
        started_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_timers_user_unique UNIQUE (user_id)
      )
    `);

    await q(`
      CREATE TABLE prj_project_portals (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid NOT NULL REFERENCES prj_projects(id) ON DELETE CASCADE,
        token        text NOT NULL,
        active       boolean NOT NULL DEFAULT true,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_project_portals_token_unique UNIQUE (token),
        CONSTRAINT prj_project_portals_project_unique UNIQUE (project_id)
      )
    `);

    for (const table of [
      'prj_goals',
      'prj_goal_projects',
      'prj_portfolios',
      'prj_portfolio_projects',
      'prj_task_timers',
      'prj_project_portals',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS prj_project_portals`);
    await q(`DROP TABLE IF EXISTS prj_task_timers`);
    await q(`DROP TABLE IF EXISTS prj_portfolio_projects`);
    await q(`DROP TABLE IF EXISTS prj_portfolios`);
    await q(`DROP TABLE IF EXISTS prj_goal_projects`);
    await q(`DROP TABLE IF EXISTS prj_goals`);
    await q(`ALTER TABLE prj_intake_submissions DROP CONSTRAINT IF EXISTS prj_intake_submissions_triage_check`);
    await q(`ALTER TABLE prj_intake_submissions DROP COLUMN IF EXISTS triage_status`);
  }
}
