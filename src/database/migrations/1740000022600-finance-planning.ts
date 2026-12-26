import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Finance: enterprise performance management. A plan is a budget or a forecast for one fiscal
 * year and scenario; its lines are monthly amounts per GL account and optional segments
 * (department, location, project, class) — the same dimensions journal lines carry, so plans
 * compare directly against actuals. Approval runs through the platform approval engine.
 */
export class FinancePlanning1740000022600 implements MigrationInterface {
  name = 'FinancePlanning1740000022600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_plans (
        id                   uuid PRIMARY KEY,
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        name                 text NOT NULL,
        kind                 text NOT NULL DEFAULT 'budget',
        scenario             text NOT NULL DEFAULT 'base',
        fiscal_year          integer NOT NULL,
        period_start         date NOT NULL,
        period_end           date NOT NULL,
        currency             text NOT NULL,
        status               text NOT NULL DEFAULT 'draft',
        version              integer NOT NULL DEFAULT 1,
        source_plan_id       uuid REFERENCES fin_plans(id),
        is_primary           boolean NOT NULL DEFAULT false,
        actuals_through      date,
        notes                text,
        approval_request_id  uuid,
        created_by           uuid REFERENCES core_users(id),
        approved_by          uuid REFERENCES core_users(id),
        approved_at          timestamptz,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_plans_kind_check CHECK (kind IN ('budget','forecast')),
        CONSTRAINT fin_plans_status_check CHECK (status IN ('draft','submitted','approved','rejected','locked','archived')),
        CONSTRAINT fin_plans_scenario_check CHECK (scenario ~ '^[a-z][a-z0-9_]{1,30}$'),
        CONSTRAINT fin_plans_range_check CHECK (period_end > period_start)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_plans_name_idx ON fin_plans (workspace_id, lower(name))`);
    await q(`CREATE UNIQUE INDEX fin_plans_primary_idx ON fin_plans (workspace_id, fiscal_year, kind) WHERE is_primary`);
    await q(`CREATE INDEX fin_plans_year_idx ON fin_plans (workspace_id, fiscal_year, status)`);

    await q(`
      CREATE TABLE fin_plan_lines (
        id             uuid PRIMARY KEY,
        plan_id        uuid NOT NULL REFERENCES fin_plans(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        account_id     uuid NOT NULL REFERENCES fin_accounts(id),
        department_id  uuid REFERENCES cfg_options(id),
        location_id    uuid REFERENCES peo_locations(id),
        project_id     uuid REFERENCES prj_projects(id),
        class_id       uuid REFERENCES fin_classes(id),
        dim_key        text NOT NULL,
        period_start   date NOT NULL,
        amount         numeric(18,2) NOT NULL,
        note           text,
        updated_by     uuid REFERENCES core_users(id),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_plan_lines_month_check CHECK (extract(day FROM period_start) = 1)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_plan_lines_cell_idx ON fin_plan_lines (plan_id, account_id, dim_key, period_start)`);
    await q(`CREATE INDEX fin_plan_lines_account_idx ON fin_plan_lines (plan_id, account_id)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_plans, fin_plan_lines TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS fin_plan_lines`);
    await queryRunner.query(`DROP TABLE IF EXISTS fin_plans`);
  }
}
