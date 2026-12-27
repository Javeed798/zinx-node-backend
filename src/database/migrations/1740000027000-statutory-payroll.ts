import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 2: statutory payroll — tax settings, employee pay profiles, benefit
 * premiums, employer cost, GL journal and bank-file metadata on posted runs.
 */
export class StatutoryPayroll1740000027000 implements MigrationInterface {
  name = 'StatutoryPayroll1740000027000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE peo_payroll_settings (
        workspace_id        uuid PRIMARY KEY REFERENCES core_workspaces(id),
        country             text NOT NULL DEFAULT 'IN',
        pf_enabled          boolean NOT NULL DEFAULT true,
        esi_enabled         boolean NOT NULL DEFAULT true,
        pt_enabled          boolean NOT NULL DEFAULT true,
        tds_enabled         boolean NOT NULL DEFAULT true,
        pf_wage_ceiling     numeric(14,2) NOT NULL DEFAULT 15000,
        esi_wage_ceiling    numeric(14,2) NOT NULL DEFAULT 21000,
        basic_percent       numeric(5,2) NOT NULL DEFAULT 50,
        pt_state            text NOT NULL DEFAULT 'KA',
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_payroll_settings_country_check CHECK (country IN ('IN','US','GB'))
      )
    `);

    await q(`
      CREATE TABLE peo_payroll_profiles (
        employee_id         uuid PRIMARY KEY REFERENCES peo_employees(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        pan                 text,
        uan                 text,
        esi_number          text,
        pf_applicable       boolean NOT NULL DEFAULT true,
        esi_applicable      boolean NOT NULL DEFAULT true,
        pt_state            text,
        tax_regime          text NOT NULL DEFAULT 'new',
        bank_account        text,
        bank_ifsc           text,
        bank_name           text,
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_payroll_profiles_regime_check CHECK (tax_regime IN ('new','old'))
      )
    `);
    await q(`CREATE INDEX peo_payroll_profiles_ws_idx ON peo_payroll_profiles (workspace_id)`);

    await q(`ALTER TABLE peo_benefit_plans ADD COLUMN IF NOT EXISTS employee_premium numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE peo_benefit_plans ADD COLUMN IF NOT EXISTS employer_premium numeric(14,2) NOT NULL DEFAULT 0`);

    await q(`ALTER TABLE peo_payroll_runs ADD COLUMN IF NOT EXISTS total_employer numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE peo_payroll_runs ADD COLUMN IF NOT EXISTS journal_id uuid`);
    await q(`ALTER TABLE peo_payroll_runs ADD COLUMN IF NOT EXISTS journal_number text`);
    await q(`ALTER TABLE peo_payroll_runs ADD COLUMN IF NOT EXISTS bank_file_at timestamptz`);

    await q(`
      UPDATE fin_accounts SET system_key = 'salaries_expense'
       WHERE lower(code) = '6100' AND system_key IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM fin_accounts a2
            WHERE a2.workspace_id = fin_accounts.workspace_id AND a2.system_key = 'salaries_expense'
         )
    `);
    await q(`
      UPDATE fin_accounts SET system_key = 'salaries_payable'
       WHERE lower(code) = '2300' AND system_key IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM fin_accounts a2
            WHERE a2.workspace_id = fin_accounts.workspace_id AND a2.system_key = 'salaries_payable'
         )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE peo_payroll_runs DROP COLUMN IF EXISTS bank_file_at`);
    await q(`ALTER TABLE peo_payroll_runs DROP COLUMN IF EXISTS journal_number`);
    await q(`ALTER TABLE peo_payroll_runs DROP COLUMN IF EXISTS journal_id`);
    await q(`ALTER TABLE peo_payroll_runs DROP COLUMN IF EXISTS total_employer`);
    await q(`ALTER TABLE peo_benefit_plans DROP COLUMN IF EXISTS employer_premium`);
    await q(`ALTER TABLE peo_benefit_plans DROP COLUMN IF EXISTS employee_premium`);
    await q(`DROP TABLE IF EXISTS peo_payroll_profiles`);
    await q(`DROP TABLE IF EXISTS peo_payroll_settings`);
  }
}
