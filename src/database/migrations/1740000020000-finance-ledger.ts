import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Finance (`fin`) general ledger: chart of accounts, double-entry journals and
 * per-workspace finance settings. CRM invoices, Supply vendor invoices/payments
 * and People expense claims are posted here by the subledger sync; the unique
 * `(workspace_id, source_type, source_id)` index makes that posting idempotent.
 */
export class FinanceLedger1740000020000 implements MigrationInterface {
  name = 'FinanceLedger1740000020000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_settings (
        workspace_id            uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id         uuid NOT NULL REFERENCES core_organizations(id),
        base_currency           text NOT NULL DEFAULT 'USD',
        fiscal_year_start_month integer NOT NULL DEFAULT 4,
        lock_date               date,
        auto_post               boolean NOT NULL DEFAULT true,
        last_synced_at          timestamptz,
        updated_by              uuid REFERENCES core_users(id),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_settings_fy_month_check CHECK (fiscal_year_start_month BETWEEN 1 AND 12)
      )
    `);

    await q(`
      CREATE TABLE fin_accounts (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        code          text NOT NULL,
        name          text NOT NULL,
        account_type  text NOT NULL,
        subtype       text,
        system_key    text,
        parent_id     uuid REFERENCES fin_accounts(id),
        description   text,
        is_active     boolean NOT NULL DEFAULT true,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_accounts_type_check CHECK (account_type IN ('asset','liability','equity','revenue','expense'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_accounts_code_idx ON fin_accounts (workspace_id, lower(code))`);
    await q(`CREATE UNIQUE INDEX fin_accounts_system_key_idx ON fin_accounts (workspace_id, system_key) WHERE system_key IS NOT NULL`);

    await q(`
      CREATE TABLE fin_journal_entries (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        number          text NOT NULL,
        entry_date      date NOT NULL,
        memo            text,
        status          text NOT NULL DEFAULT 'draft',
        source_type     text NOT NULL DEFAULT 'manual',
        source_id       uuid,
        source_ref      text,
        reversal_of_id  uuid REFERENCES fin_journal_entries(id),
        total           numeric(18,2) NOT NULL DEFAULT 0,
        currency        text NOT NULL,
        created_by      uuid REFERENCES core_users(id),
        posted_by       uuid REFERENCES core_users(id),
        posted_at       timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_journal_entries_status_check CHECK (status IN ('draft','posted','reversed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_journal_entries_number_idx ON fin_journal_entries (organization_id, number)`);
    await q(`CREATE UNIQUE INDEX fin_journal_entries_source_idx ON fin_journal_entries (workspace_id, source_type, source_id) WHERE source_id IS NOT NULL`);
    await q(`CREATE INDEX fin_journal_entries_ws_date_idx ON fin_journal_entries (workspace_id, entry_date DESC, created_at DESC)`);

    await q(`
      CREATE TABLE fin_journal_lines (
        id            uuid PRIMARY KEY,
        entry_id      uuid NOT NULL REFERENCES fin_journal_entries(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        account_id    uuid NOT NULL REFERENCES fin_accounts(id),
        line_no       integer NOT NULL,
        description   text,
        debit         numeric(18,2) NOT NULL DEFAULT 0,
        credit        numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT fin_journal_lines_amount_check CHECK (debit >= 0 AND credit >= 0 AND (debit > 0) <> (credit > 0))
      )
    `);
    await q(`CREATE INDEX fin_journal_lines_entry_idx ON fin_journal_lines (entry_id)`);
    await q(`CREATE INDEX fin_journal_lines_account_idx ON fin_journal_lines (workspace_id, account_id)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_settings, fin_accounts, fin_journal_entries, fin_journal_lines TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS fin_journal_lines`);
    await queryRunner.query(`DROP TABLE IF EXISTS fin_journal_entries`);
    await queryRunner.query(`DROP TABLE IF EXISTS fin_accounts`);
    await queryRunner.query(`DROP TABLE IF EXISTS fin_settings`);
  }
}
