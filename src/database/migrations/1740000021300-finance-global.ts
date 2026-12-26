import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Finance: global business management. Each workspace is a legal entity (subsidiary) of its
 * organization; `fin_entity_profiles` adds the legal details and the consolidation tree on top of
 * `core_workspaces` rather than introducing a second entity table.
 *
 * Multi-currency: rates are organization-wide (`1 from_currency = rate to_currency`). Journal
 * lines always carry base-currency `debit`/`credit`; foreign-currency entries also keep the
 * transaction amounts and the rate used, so balances can be revalued and audited.
 *
 * Intercompany: one transaction posts a matched pair of entries in two entities of the same
 * organization in a single database transaction; the lines carry `counterparty_workspace_id`
 * so consolidation can eliminate them.
 */
export class FinanceGlobal1740000021300 implements MigrationInterface {
  name = 'FinanceGlobal1740000021300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_exchange_rates (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        from_currency    text NOT NULL,
        to_currency      text NOT NULL,
        rate_type        text NOT NULL DEFAULT 'spot',
        rate_date        date NOT NULL,
        rate             numeric(24,10) NOT NULL,
        source           text,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_exchange_rates_type_check CHECK (rate_type IN ('spot','average')),
        CONSTRAINT fin_exchange_rates_rate_check CHECK (rate > 0),
        CONSTRAINT fin_exchange_rates_pair_check CHECK (from_currency <> to_currency
          AND from_currency ~ '^[A-Z]{3}$' AND to_currency ~ '^[A-Z]{3}$')
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_exchange_rates_key_idx ON fin_exchange_rates (organization_id, from_currency, to_currency, rate_type, rate_date)`);
    await q(`CREATE INDEX fin_exchange_rates_lookup_idx ON fin_exchange_rates (organization_id, from_currency, to_currency, rate_type, rate_date DESC)`);

    await q(`
      ALTER TABLE fin_journal_entries
        ADD COLUMN txn_currency  text,
        ADD COLUMN exchange_rate numeric(24,10),
        ADD CONSTRAINT fin_journal_entries_fx_check CHECK ((txn_currency IS NULL) = (exchange_rate IS NULL) AND (exchange_rate IS NULL OR exchange_rate > 0))
    `);
    await q(`
      ALTER TABLE fin_journal_lines
        ADD COLUMN txn_debit                 numeric(18,2),
        ADD COLUMN txn_credit                numeric(18,2),
        ADD COLUMN counterparty_workspace_id uuid REFERENCES core_workspaces(id)
    `);
    await q(`CREATE INDEX fin_journal_lines_counterparty_idx ON fin_journal_lines (workspace_id, counterparty_workspace_id) WHERE counterparty_workspace_id IS NOT NULL`);
    await q(`ALTER TABLE fin_accounts ADD COLUMN currency text`);

    await q(`
      CREATE TABLE fin_entity_profiles (
        workspace_id          uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id       uuid NOT NULL REFERENCES core_organizations(id),
        legal_name            text,
        short_code            text,
        tax_id                text,
        registration_no       text,
        country               text,
        address               text,
        parent_workspace_id   uuid REFERENCES core_workspaces(id),
        ownership_pct         numeric(5,2) NOT NULL DEFAULT 100,
        consolidation_method  text NOT NULL DEFAULT 'full',
        updated_by            uuid REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_entity_profiles_method_check CHECK (consolidation_method IN ('full','equity','none')),
        CONSTRAINT fin_entity_profiles_pct_check CHECK (ownership_pct > 0 AND ownership_pct <= 100),
        CONSTRAINT fin_entity_profiles_parent_check CHECK (parent_workspace_id IS NULL OR parent_workspace_id <> workspace_id)
      )
    `);
    await q(`CREATE INDEX fin_entity_profiles_parent_idx ON fin_entity_profiles (organization_id, parent_workspace_id)`);
    await q(`CREATE UNIQUE INDEX fin_entity_profiles_code_idx ON fin_entity_profiles (organization_id, lower(short_code)) WHERE short_code IS NOT NULL`);

    await q(`
      CREATE TABLE fin_revaluations (
        id                 uuid PRIMARY KEY,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        as_of              date NOT NULL,
        status             text NOT NULL DEFAULT 'posted',
        total              numeric(18,2) NOT NULL,
        lines              jsonb NOT NULL,
        entry_id           uuid REFERENCES fin_journal_entries(id),
        reversal_entry_id  uuid REFERENCES fin_journal_entries(id),
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_revaluations_status_check CHECK (status IN ('posted','reversed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_revaluations_date_idx ON fin_revaluations (workspace_id, as_of) WHERE status = 'posted'`);

    await q(`
      CREATE TABLE fin_intercompany (
        id                 uuid PRIMARY KEY,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        number             text NOT NULL,
        from_workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        to_workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        txn_date           date NOT NULL,
        currency           text NOT NULL,
        amount             numeric(18,2) NOT NULL,
        memo               text,
        from_account_id    uuid NOT NULL REFERENCES fin_accounts(id),
        to_account_id      uuid NOT NULL REFERENCES fin_accounts(id),
        status             text NOT NULL DEFAULT 'posted',
        from_entry_id      uuid REFERENCES fin_journal_entries(id),
        to_entry_id        uuid REFERENCES fin_journal_entries(id),
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        reversed_by        uuid REFERENCES core_users(id),
        reversed_at        timestamptz,
        CONSTRAINT fin_intercompany_status_check CHECK (status IN ('posted','reversed')),
        CONSTRAINT fin_intercompany_amount_check CHECK (amount > 0),
        CONSTRAINT fin_intercompany_parties_check CHECK (from_workspace_id <> to_workspace_id)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_intercompany_number_idx ON fin_intercompany (organization_id, number)`);
    await q(`CREATE INDEX fin_intercompany_from_idx ON fin_intercompany (from_workspace_id, txn_date DESC)`);
    await q(`CREATE INDEX fin_intercompany_to_idx ON fin_intercompany (to_workspace_id, txn_date DESC)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_exchange_rates, fin_entity_profiles, fin_revaluations, fin_intercompany TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_intercompany`);
    await q(`DROP TABLE IF EXISTS fin_revaluations`);
    await q(`DROP TABLE IF EXISTS fin_entity_profiles`);
    await q(`ALTER TABLE fin_accounts DROP COLUMN IF EXISTS currency`);
    await q(`ALTER TABLE fin_journal_lines DROP COLUMN IF EXISTS counterparty_workspace_id, DROP COLUMN IF EXISTS txn_credit, DROP COLUMN IF EXISTS txn_debit`);
    await q(`ALTER TABLE fin_journal_entries DROP CONSTRAINT IF EXISTS fin_journal_entries_fx_check, DROP COLUMN IF EXISTS exchange_rate, DROP COLUMN IF EXISTS txn_currency`);
    await q(`DROP TABLE IF EXISTS fin_exchange_rates`);
  }
}
