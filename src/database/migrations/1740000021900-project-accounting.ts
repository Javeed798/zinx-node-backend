import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Project accounting on Work projects: commercial terms, category budgets, per-person rates,
 * direct costs, and the link between billed time/costs and customer invoices.
 *
 * Labour actuals come from approved People timesheet entries tagged with the project; nothing
 * here copies hours. A time entry or cost counts as billed while it is linked to an invoice
 * that is not void, so voiding the invoice releases it for billing again.
 */
export class ProjectAccounting1740000021900 implements MigrationInterface {
  name = 'ProjectAccounting1740000021900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE prj_financials (
        project_id          uuid PRIMARY KEY REFERENCES prj_projects(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        billing_model       text NOT NULL DEFAULT 'non_billable',
        company_id          uuid REFERENCES crm_companies(id),
        default_bill_rate   numeric(12,2),
        default_cost_rate   numeric(12,2),
        budget_hours        numeric(12,2),
        fixed_fee           numeric(18,2),
        tax_rate            numeric(6,3) NOT NULL DEFAULT 0,
        payment_terms_days  integer NOT NULL DEFAULT 30,
        notes               text,
        updated_by          uuid REFERENCES core_users(id),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_financials_model_check CHECK (billing_model IN ('non_billable','time_and_materials','fixed_fee')),
        CONSTRAINT prj_financials_amounts_check CHECK (
          coalesce(default_bill_rate, 0) >= 0 AND coalesce(default_cost_rate, 0) >= 0 AND coalesce(budget_hours, 0) >= 0
          AND coalesce(fixed_fee, 0) >= 0 AND tax_rate >= 0 AND tax_rate <= 100 AND payment_terms_days BETWEEN 0 AND 365)
      )
    `);
    await q(`CREATE INDEX prj_financials_ws_idx ON prj_financials (workspace_id)`);

    await q(`
      CREATE TABLE prj_budget_lines (
        id            uuid PRIMARY KEY,
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        category      text NOT NULL,
        description   text,
        amount        numeric(18,2) NOT NULL,
        position      integer NOT NULL DEFAULT 0,
        CONSTRAINT prj_budget_lines_category_check CHECK (category IN ('labor','materials','subcontract','travel','expenses','other')),
        CONSTRAINT prj_budget_lines_amount_check CHECK (amount >= 0)
      )
    `);
    await q(`CREATE INDEX prj_budget_lines_project_idx ON prj_budget_lines (project_id, position)`);

    await q(`
      CREATE TABLE prj_rates (
        project_id  uuid NOT NULL REFERENCES prj_projects(id),
        user_id     uuid NOT NULL REFERENCES core_users(id),
        bill_rate   numeric(12,2),
        cost_rate   numeric(12,2),
        PRIMARY KEY (project_id, user_id),
        CONSTRAINT prj_rates_check CHECK (coalesce(bill_rate, 0) >= 0 AND coalesce(cost_rate, 0) >= 0)
      )
    `);

    await q(`
      CREATE TABLE prj_costs (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        project_id       uuid NOT NULL REFERENCES prj_projects(id),
        cost_date        date NOT NULL,
        category         text NOT NULL,
        description      text NOT NULL,
        vendor           text,
        amount           numeric(18,2) NOT NULL,
        billable         boolean NOT NULL DEFAULT false,
        markup_pct       numeric(6,2) NOT NULL DEFAULT 0,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT prj_costs_category_check CHECK (category IN ('materials','subcontract','travel','expenses','other')),
        CONSTRAINT prj_costs_amount_check CHECK (amount > 0 AND markup_pct >= 0 AND markup_pct <= 500)
      )
    `);
    await q(`CREATE INDEX prj_costs_project_idx ON prj_costs (project_id, cost_date DESC) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE prj_billing_items (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        invoice_id    uuid NOT NULL REFERENCES crm_invoices(id),
        source_type   text NOT NULL,
        source_id     uuid,
        description   text NOT NULL,
        hours         numeric(12,2),
        amount        numeric(18,2) NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_billing_items_type_check CHECK (source_type IN ('time','cost','fee')),
        CONSTRAINT prj_billing_items_source_check CHECK ((source_type = 'fee') = (source_id IS NULL))
      )
    `);
    await q(`CREATE INDEX prj_billing_items_project_idx ON prj_billing_items (project_id)`);
    await q(`CREATE INDEX prj_billing_items_invoice_idx ON prj_billing_items (invoice_id)`);
    await q(`CREATE INDEX prj_billing_items_source_idx ON prj_billing_items (source_type, source_id) WHERE source_id IS NOT NULL`);
    await q(`CREATE INDEX peo_timesheet_entries_project_idx ON peo_timesheet_entries (project_id) WHERE project_id IS NOT NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON prj_financials, prj_budget_lines, prj_rates, prj_costs, prj_billing_items TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS peo_timesheet_entries_project_idx`);
    for (const t of ['prj_billing_items', 'prj_costs', 'prj_rates', 'prj_budget_lines', 'prj_financials']) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${t}`);
    }
  }
}
