import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Finance control layer that top-tier ERPs ship beside the ledger:
 * fixed assets, tax, account reconciliation, allocations, prepaid/accrual
 * schedules, journal approvals, year-end close, flux notes, credit limits,
 * dunning, leases, bad-debt provisions, saved reports and IC matching.
 *
 * Records are written through TypeORM; balances, aging, flux and the CFO
 * cockpit stay on SQL because they aggregate the live ledger.
 */
export class FinanceControl1740000025700 implements MigrationInterface {
  name = 'FinanceControl1740000025700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_control_settings (
        workspace_id                 uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id              uuid NOT NULL REFERENCES core_organizations(id),
        require_journal_approval     boolean NOT NULL DEFAULT false,
        journal_approval_threshold   numeric(18,2) NOT NULL DEFAULT 0,
        budget_control_mode          text NOT NULL DEFAULT 'warn',
        dunning_days                 integer[] NOT NULL DEFAULT '{7,21,45}',
        default_tax_code_id          uuid,
        updated_by                   uuid REFERENCES core_users(id),
        updated_at                   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_control_budget_mode_check CHECK (budget_control_mode IN ('off','warn','block')),
        CONSTRAINT fin_control_threshold_check CHECK (journal_approval_threshold >= 0)
      )
    `);

    await q(`
      CREATE TABLE fin_fixed_assets (
        id                    uuid PRIMARY KEY,
        organization_id       uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        number                text NOT NULL,
        name                  text NOT NULL,
        category              text NOT NULL DEFAULT 'equipment',
        acquired_on           date NOT NULL,
        in_service_on         date NOT NULL,
        cost                  numeric(18,2) NOT NULL,
        salvage               numeric(18,2) NOT NULL DEFAULT 0,
        useful_life_months    integer NOT NULL,
        method                text NOT NULL DEFAULT 'straight_line',
        tax_method            text NOT NULL DEFAULT 'straight_line',
        tax_life_months       integer,
        accumulated           numeric(18,2) NOT NULL DEFAULT 0,
        tax_accumulated       numeric(18,2) NOT NULL DEFAULT 0,
        book_value            numeric(18,2) NOT NULL,
        depreciated_through   date,
        status                text NOT NULL DEFAULT 'active',
        asset_account_id      uuid REFERENCES fin_accounts(id),
        accum_account_id      uuid REFERENCES fin_accounts(id),
        expense_account_id    uuid REFERENCES fin_accounts(id),
        department_id         uuid,
        location_id           uuid,
        source_asset_id       uuid,
        disposed_on           date,
        disposal_proceeds     numeric(18,2),
        notes                 text,
        created_by            uuid REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_fa_method_check CHECK (method IN ('straight_line','declining_balance','none')),
        CONSTRAINT fin_fa_tax_method_check CHECK (tax_method IN ('straight_line','declining_balance','none','macrs')),
        CONSTRAINT fin_fa_status_check CHECK (status IN ('draft','active','impaired','disposed')),
        CONSTRAINT fin_fa_amounts_check CHECK (cost > 0 AND salvage >= 0 AND salvage < cost AND useful_life_months BETWEEN 1 AND 600)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_fa_number_idx ON fin_fixed_assets (organization_id, number)`);
    await q(`CREATE INDEX fin_fa_ws_idx ON fin_fixed_assets (workspace_id, status)`);

    await q(`
      CREATE TABLE fin_fa_depreciation (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        asset_id        uuid NOT NULL REFERENCES fin_fixed_assets(id) ON DELETE CASCADE,
        period_end      date NOT NULL,
        book            text NOT NULL DEFAULT 'gaap',
        amount          numeric(18,2) NOT NULL,
        opening_value   numeric(18,2) NOT NULL,
        closing_value   numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_fa_dep_book_check CHECK (book IN ('gaap','tax')),
        CONSTRAINT fin_fa_dep_amount_check CHECK (amount >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_fa_dep_period_idx ON fin_fa_depreciation (asset_id, period_end, book)`);

    await q(`
      CREATE TABLE fin_tax_codes (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        code            text NOT NULL,
        name            text NOT NULL,
        kind            text NOT NULL DEFAULT 'vat',
        rate            numeric(8,4) NOT NULL,
        jurisdiction    text,
        recoverable     boolean NOT NULL DEFAULT true,
        reverse_charge  boolean NOT NULL DEFAULT false,
        is_active       boolean NOT NULL DEFAULT true,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_tax_kind_check CHECK (kind IN ('vat','gst','sales','withholding','exempt')),
        CONSTRAINT fin_tax_rate_check CHECK (rate >= 0 AND rate <= 100)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_tax_codes_code_idx ON fin_tax_codes (workspace_id, lower(code))`);

    await q(`
      ALTER TABLE fin_control_settings
        ADD CONSTRAINT fin_control_tax_fk FOREIGN KEY (default_tax_code_id) REFERENCES fin_tax_codes(id)
    `);

    await q(`
      CREATE TABLE fin_tax_returns (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        output_tax      numeric(18,2) NOT NULL DEFAULT 0,
        input_tax       numeric(18,2) NOT NULL DEFAULT 0,
        net_payable     numeric(18,2) NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'draft',
        filed_at        timestamptz,
        filed_by        uuid REFERENCES core_users(id),
        notes           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_tax_return_status_check CHECK (status IN ('draft','filed','paid')),
        CONSTRAINT fin_tax_return_period_check CHECK (period_end >= period_start)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_tax_return_period_idx ON fin_tax_returns (workspace_id, period_start, period_end)`);

    await q(`
      CREATE TABLE fin_account_recs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        account_id      uuid NOT NULL REFERENCES fin_accounts(id),
        period_end      date NOT NULL,
        gl_balance      numeric(18,2) NOT NULL,
        support_balance numeric(18,2) NOT NULL DEFAULT 0,
        difference      numeric(18,2) NOT NULL DEFAULT 0,
        risk            text NOT NULL DEFAULT 'medium',
        status          text NOT NULL DEFAULT 'open',
        preparer_id     uuid REFERENCES core_users(id),
        reviewer_id     uuid REFERENCES core_users(id),
        certified_at    timestamptz,
        notes           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_rec_status_check CHECK (status IN ('open','prepared','certified','rejected')),
        CONSTRAINT fin_rec_risk_check CHECK (risk IN ('low','medium','high'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_account_recs_uniq ON fin_account_recs (workspace_id, account_id, period_end)`);

    await q(`
      CREATE TABLE fin_account_rec_items (
        id              uuid PRIMARY KEY,
        rec_id          uuid NOT NULL REFERENCES fin_account_recs(id) ON DELETE CASCADE,
        description     text NOT NULL,
        amount          numeric(18,2) NOT NULL,
        item_date       date,
        cleared         boolean NOT NULL DEFAULT false
      )
    `);

    await q(`
      CREATE TABLE fin_allocation_rules (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        name                text NOT NULL,
        source_account_id   uuid NOT NULL REFERENCES fin_accounts(id),
        source_department_id uuid,
        basis               text NOT NULL DEFAULT 'percent',
        is_active           boolean NOT NULL DEFAULT true,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_alloc_basis_check CHECK (basis IN ('percent','equal','headcount'))
      )
    `);

    await q(`
      CREATE TABLE fin_allocation_targets (
        id              uuid PRIMARY KEY,
        rule_id         uuid NOT NULL REFERENCES fin_allocation_rules(id) ON DELETE CASCADE,
        account_id      uuid NOT NULL REFERENCES fin_accounts(id),
        department_id   uuid,
        percent         numeric(8,4) NOT NULL DEFAULT 0,
        CONSTRAINT fin_alloc_pct_check CHECK (percent >= 0 AND percent <= 100)
      )
    `);

    await q(`
      CREATE TABLE fin_allocation_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        rule_id         uuid NOT NULL REFERENCES fin_allocation_rules(id),
        period_end      date NOT NULL,
        amount          numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_alloc_run_uniq ON fin_allocation_runs (rule_id, period_end)`);

    await q(`
      CREATE TABLE fin_schedules (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        number              text NOT NULL,
        kind                text NOT NULL,
        name                text NOT NULL,
        start_on            date NOT NULL,
        periods             integer NOT NULL,
        amount              numeric(18,2) NOT NULL,
        remaining           numeric(18,2) NOT NULL,
        debit_account_id    uuid NOT NULL REFERENCES fin_accounts(id),
        credit_account_id   uuid NOT NULL REFERENCES fin_accounts(id),
        status              text NOT NULL DEFAULT 'active',
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_sched_kind_check CHECK (kind IN ('prepaid','accrual','deferral')),
        CONSTRAINT fin_sched_status_check CHECK (status IN ('active','complete','cancelled')),
        CONSTRAINT fin_sched_periods_check CHECK (periods BETWEEN 1 AND 120 AND amount > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_schedules_number_idx ON fin_schedules (organization_id, number)`);

    await q(`
      CREATE TABLE fin_schedule_lines (
        id              uuid PRIMARY KEY,
        schedule_id     uuid NOT NULL REFERENCES fin_schedules(id) ON DELETE CASCADE,
        period_end      date NOT NULL,
        amount          numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        posted_at       timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_schedule_lines_uniq ON fin_schedule_lines (schedule_id, period_end)`);

    await q(`
      CREATE TABLE fin_journal_approvals (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        journal_id      uuid NOT NULL REFERENCES fin_journal_entries(id) ON DELETE CASCADE,
        status          text NOT NULL DEFAULT 'pending',
        requested_by    uuid REFERENCES core_users(id),
        decided_by      uuid REFERENCES core_users(id),
        decided_at      timestamptz,
        reason          text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_jnl_appr_status_check CHECK (status IN ('pending','approved','rejected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_jnl_appr_journal_idx ON fin_journal_approvals (journal_id)`);

    await q(`
      CREATE TABLE fin_year_end_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        fiscal_year     integer NOT NULL,
        net_income      numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_year_end_uniq ON fin_year_end_runs (workspace_id, fiscal_year)`);

    await q(`
      CREATE TABLE fin_flux_notes (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        account_id      uuid NOT NULL REFERENCES fin_accounts(id),
        period_end      date NOT NULL,
        basis           text NOT NULL DEFAULT 'prior_period',
        variance        numeric(18,2) NOT NULL,
        explanation     text NOT NULL,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_flux_basis_check CHECK (basis IN ('prior_period','prior_year'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_flux_notes_uniq ON fin_flux_notes (workspace_id, account_id, period_end, basis)`);

    await q(`
      CREATE TABLE fin_credit_limits (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        company_id      uuid NOT NULL REFERENCES crm_companies(id),
        credit_limit    numeric(18,2) NOT NULL,
        hold            boolean NOT NULL DEFAULT false,
        risk_score      integer NOT NULL DEFAULT 50,
        notes           text,
        updated_by      uuid REFERENCES core_users(id),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_credit_limit_check CHECK (credit_limit >= 0 AND risk_score BETWEEN 0 AND 100)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_credit_limits_company_idx ON fin_credit_limits (workspace_id, company_id)`);

    await q(`
      CREATE TABLE fin_dunning_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        as_of           date NOT NULL,
        notices         integer NOT NULL DEFAULT 0,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_dunning_notices (
        id              uuid PRIMARY KEY,
        run_id          uuid NOT NULL REFERENCES fin_dunning_runs(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        invoice_id      uuid NOT NULL,
        company_id      uuid,
        level           integer NOT NULL,
        amount          numeric(18,2) NOT NULL,
        days_overdue    integer NOT NULL,
        status          text NOT NULL DEFAULT 'queued',
        CONSTRAINT fin_dunning_level_check CHECK (level BETWEEN 1 AND 4),
        CONSTRAINT fin_dunning_status_check CHECK (status IN ('queued','sent','paused'))
      )
    `);

    await q(`
      CREATE TABLE fin_leases (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        name                text NOT NULL,
        lessor              text,
        start_on            date NOT NULL,
        term_months         integer NOT NULL,
        payment             numeric(18,2) NOT NULL,
        discount_rate       numeric(8,4) NOT NULL,
        rou_asset           numeric(18,2) NOT NULL,
        liability           numeric(18,2) NOT NULL,
        accum_dep           numeric(18,2) NOT NULL DEFAULT 0,
        status              text NOT NULL DEFAULT 'active',
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_lease_status_check CHECK (status IN ('draft','active','ended')),
        CONSTRAINT fin_lease_term_check CHECK (term_months BETWEEN 1 AND 600 AND payment > 0 AND discount_rate >= 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_leases_number_idx ON fin_leases (organization_id, number)`);

    await q(`
      CREATE TABLE fin_lease_periods (
        id              uuid PRIMARY KEY,
        lease_id        uuid NOT NULL REFERENCES fin_leases(id) ON DELETE CASCADE,
        period_end      date NOT NULL,
        interest        numeric(18,2) NOT NULL,
        principal       numeric(18,2) NOT NULL,
        depreciation    numeric(18,2) NOT NULL,
        liability_after numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_lease_periods_uniq ON fin_lease_periods (lease_id, period_end)`);

    await q(`
      CREATE TABLE fin_provisions (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        as_of           date NOT NULL,
        method          text NOT NULL DEFAULT 'aging',
        amount          numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_prov_method_check CHECK (method IN ('aging','percent'))
      )
    `);

    await q(`
      CREATE TABLE fin_saved_reports (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        kind            text NOT NULL,
        definition      jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_saved_kind_check CHECK (kind IN ('pnl','balance_sheet','trial_balance','flux','cash'))
      )
    `);

    await q(`
      CREATE TABLE fin_ic_matches (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id            uuid NOT NULL REFERENCES core_workspaces(id),
        counterparty_workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        period_end              date NOT NULL,
        our_balance             numeric(18,2) NOT NULL,
        their_balance           numeric(18,2) NOT NULL,
        difference              numeric(18,2) NOT NULL,
        status                  text NOT NULL DEFAULT 'open',
        notes                   text,
        created_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_ic_match_status_check CHECK (status IN ('open','matched','exception'))
      )
    `);

    await q(`UPDATE fin_accounts SET system_key = 'accum_dep' WHERE code = '1590' AND system_key IS NULL`);
    await q(`UPDATE fin_accounts SET system_key = 'dep_expense' WHERE code = '6600' AND system_key IS NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            fin_control_settings, fin_fixed_assets, fin_fa_depreciation, fin_tax_codes, fin_tax_returns,
            fin_account_recs, fin_account_rec_items, fin_allocation_rules, fin_allocation_targets, fin_allocation_runs,
            fin_schedules, fin_schedule_lines, fin_journal_approvals, fin_year_end_runs, fin_flux_notes,
            fin_credit_limits, fin_dunning_runs, fin_dunning_notices, fin_leases, fin_lease_periods,
            fin_provisions, fin_saved_reports, fin_ic_matches
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'fin_ic_matches', 'fin_saved_reports', 'fin_provisions', 'fin_lease_periods', 'fin_leases',
      'fin_dunning_notices', 'fin_dunning_runs', 'fin_credit_limits', 'fin_flux_notes', 'fin_year_end_runs',
      'fin_journal_approvals', 'fin_schedule_lines', 'fin_schedules', 'fin_allocation_runs',
      'fin_allocation_targets', 'fin_allocation_rules', 'fin_account_rec_items', 'fin_account_recs',
      'fin_tax_returns', 'fin_tax_codes', 'fin_fa_depreciation', 'fin_fixed_assets', 'fin_control_settings',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
  }
}
