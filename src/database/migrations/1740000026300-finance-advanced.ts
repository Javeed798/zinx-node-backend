import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Second finance control wave: cash application, withholding, deferred tax,
 * secondary books, intercompany netting, FX exposure and the close pack.
 *
 * Receipts and adjustments are TypeORM records. Open invoices, book trial
 * balances, exposure and close health stay on SQL.
 */
export class FinanceAdvanced1740000026300 implements MigrationInterface {
  name = 'FinanceAdvanced1740000026300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE fin_control_settings ADD COLUMN IF NOT EXISTS deferred_tax_rate numeric(6,3) NOT NULL DEFAULT 25`);
    await q(`ALTER TABLE fin_control_settings ADD COLUMN IF NOT EXISTS withholding_rate numeric(6,3) NOT NULL DEFAULT 0`);

    await q(`
      CREATE TABLE fin_cash_receipts (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        company_id       uuid REFERENCES crm_companies(id),
        received_on      date NOT NULL,
        amount           numeric(18,2) NOT NULL,
        unapplied        numeric(18,2) NOT NULL,
        method           text NOT NULL DEFAULT 'bank_transfer',
        reference        text,
        status           text NOT NULL DEFAULT 'open',
        journal_id       uuid REFERENCES fin_journal_entries(id),
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_cash_receipt_amount_check CHECK (amount > 0 AND unapplied >= 0 AND unapplied <= amount),
        CONSTRAINT fin_cash_receipt_status_check CHECK (status IN ('open','applied','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_cash_receipts_number_idx ON fin_cash_receipts (workspace_id, number)`);

    await q(`
      CREATE TABLE fin_cash_applications (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        receipt_id   uuid NOT NULL REFERENCES fin_cash_receipts(id) ON DELETE CASCADE,
        invoice_id   uuid NOT NULL REFERENCES crm_invoices(id),
        payment_id   uuid REFERENCES sls_payments(id),
        amount       numeric(18,2) NOT NULL,
        journal_id   uuid REFERENCES fin_journal_entries(id),
        created_by   uuid REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_cash_apply_amount_check CHECK (amount > 0)
      )
    `);

    await q(`
      CREATE TABLE fin_books (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        code            text NOT NULL,
        name            text NOT NULL,
        kind            text NOT NULL,
        is_primary      boolean NOT NULL DEFAULT false,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_books_kind_check CHECK (kind IN ('primary','tax','ifrs','management'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_books_code_idx ON fin_books (workspace_id, lower(code))`);

    await q(`
      CREATE TABLE fin_book_adjustments (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        book_id      uuid NOT NULL REFERENCES fin_books(id) ON DELETE CASCADE,
        account_id   uuid NOT NULL REFERENCES fin_accounts(id),
        entry_date   date NOT NULL,
        debit        numeric(18,2) NOT NULL DEFAULT 0,
        credit       numeric(18,2) NOT NULL DEFAULT 0,
        memo         text,
        created_by   uuid REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_book_adj_side_check CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
      )
    `);

    await q(`
      CREATE TABLE fin_withholding_runs (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        number       text NOT NULL,
        as_of        date NOT NULL,
        rate         numeric(6,3) NOT NULL,
        amount       numeric(18,2) NOT NULL,
        journal_id   uuid REFERENCES fin_journal_entries(id),
        created_by   uuid REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_deferred_tax_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        as_of           date NOT NULL,
        rate            numeric(6,3) NOT NULL,
        temporary_diff  numeric(18,2) NOT NULL,
        amount          numeric(18,2) NOT NULL,
        journal_id      uuid REFERENCES fin_journal_entries(id),
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_ic_netting (
        id                         uuid PRIMARY KEY,
        organization_id            uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id               uuid NOT NULL REFERENCES core_workspaces(id),
        counterparty_workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        period_end                 date NOT NULL,
        receivable                 numeric(18,2) NOT NULL,
        payable                    numeric(18,2) NOT NULL,
        net                        numeric(18,2) NOT NULL,
        status                     text NOT NULL DEFAULT 'proposed',
        journal_id                 uuid REFERENCES fin_journal_entries(id),
        created_by                 uuid REFERENCES core_users(id),
        created_at                 timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_ic_net_status_check CHECK (status IN ('proposed','settled'))
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            fin_cash_receipts, fin_cash_applications, fin_books, fin_book_adjustments,
            fin_withholding_runs, fin_deferred_tax_runs, fin_ic_netting
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'fin_ic_netting', 'fin_deferred_tax_runs', 'fin_withholding_runs', 'fin_book_adjustments',
      'fin_books', 'fin_cash_applications', 'fin_cash_receipts',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    await q(`ALTER TABLE fin_control_settings DROP COLUMN IF EXISTS deferred_tax_rate`);
    await q(`ALTER TABLE fin_control_settings DROP COLUMN IF EXISTS withholding_rate`);
  }
}
