import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 6: live-style bank feeds into reconciliation, expense receipt capture
 * with OCR, expense policy, and AP bill capture for vendor invoices.
 */
export class BankFeedsOcr1740000027400 implements MigrationInterface {
  name = 'BankFeedsOcr1740000027400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE fin_bank_statements ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'import'`);
    await q(`
      DO $$ BEGIN
        ALTER TABLE fin_bank_statements DROP CONSTRAINT IF EXISTS fin_bank_statements_source_check;
        ALTER TABLE fin_bank_statements ADD CONSTRAINT fin_bank_statements_source_check CHECK (source IN ('import','feed'));
      END $$
    `);

    await q(`
      CREATE TABLE fin_bank_feeds (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        bank_account_id    uuid NOT NULL REFERENCES fin_bank_accounts(id),
        provider           text NOT NULL,
        institution_name   text,
        status             text NOT NULL DEFAULT 'active',
        auto_sync          boolean NOT NULL DEFAULT true,
        cursor             text,
        access_token       text,
        last_synced_at     timestamptz,
        last_error         text,
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_bank_feeds_provider_check CHECK (provider IN ('sandbox','ofx','plaid')),
        CONSTRAINT fin_bank_feeds_status_check CHECK (status IN ('active','paused','error','disconnected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_bank_feeds_account_idx ON fin_bank_feeds (bank_account_id) WHERE status <> 'disconnected'`);
    await q(`CREATE INDEX fin_bank_feeds_workspace_idx ON fin_bank_feeds (workspace_id, status)`);

    await q(`
      CREATE TABLE fin_bank_feed_txns (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        feed_id             uuid NOT NULL REFERENCES fin_bank_feeds(id) ON DELETE CASCADE,
        bank_account_id     uuid NOT NULL REFERENCES fin_bank_accounts(id),
        external_id         text NOT NULL,
        txn_date            date NOT NULL,
        description         text NOT NULL,
        reference           text,
        amount              numeric(18,2) NOT NULL,
        pending             boolean NOT NULL DEFAULT false,
        statement_line_id   uuid REFERENCES fin_bank_lines(id) ON DELETE SET NULL,
        raw                 jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_bank_feed_txns_amount_check CHECK (amount <> 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_bank_feed_txns_ext_idx ON fin_bank_feed_txns (feed_id, external_id)`);
    await q(`CREATE INDEX fin_bank_feed_txns_account_idx ON fin_bank_feed_txns (bank_account_id, txn_date DESC)`);

    await q(`ALTER TABLE fin_bank_lines ADD COLUMN IF NOT EXISTS feed_txn_id uuid REFERENCES fin_bank_feed_txns(id) ON DELETE SET NULL`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS fin_bank_lines_feed_txn_idx ON fin_bank_lines (feed_txn_id) WHERE feed_txn_id IS NOT NULL`);

    await q(`
      CREATE TABLE fin_expense_policies (
        workspace_id             uuid PRIMARY KEY REFERENCES core_workspaces(id),
        require_receipt          boolean NOT NULL DEFAULT false,
        receipt_required_above   numeric(18,2) NOT NULL DEFAULT 0,
        max_claim                numeric(18,2),
        category_limits          jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by               uuid REFERENCES core_users(id),
        updated_at               timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_document_captures (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        kind             text NOT NULL,
        employee_id      uuid REFERENCES peo_employees(id),
        file_name        text NOT NULL,
        mime_type        text NOT NULL,
        size_bytes       integer NOT NULL,
        file_bytes       bytea NOT NULL,
        extracted_text   text NOT NULL DEFAULT '',
        extracted        jsonb NOT NULL DEFAULT '{}'::jsonb,
        status           text NOT NULL DEFAULT 'draft',
        expense_id       uuid REFERENCES peo_expenses(id) ON DELETE SET NULL,
        invoice_id       uuid,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_document_captures_kind_check CHECK (kind IN ('expense','bill')),
        CONSTRAINT fin_document_captures_status_check CHECK (status IN ('draft','confirmed','discarded'))
      )
    `);
    await q(`CREATE INDEX fin_document_captures_ws_idx ON fin_document_captures (workspace_id, kind, status, created_at DESC)`);

    await q(`ALTER TABLE peo_expenses ADD COLUMN IF NOT EXISTS capture_id uuid REFERENCES fin_document_captures(id) ON DELETE SET NULL`);

    await q(`
      ALTER TABLE scm_vendor_invoices DROP CONSTRAINT IF EXISTS scm_vendor_invoices_source_check
    `);
    await q(`
      ALTER TABLE scm_vendor_invoices ADD CONSTRAINT scm_vendor_invoices_source_check
        CHECK (source IN ('portal','manual','email','integration','ocr'))
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            fin_bank_feeds, fin_bank_feed_txns, fin_expense_policies, fin_document_captures
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE peo_expenses DROP COLUMN IF EXISTS capture_id`);
    await q(`DROP TABLE IF EXISTS fin_document_captures`);
    await q(`DROP TABLE IF EXISTS fin_expense_policies`);
    await q(`DROP INDEX IF EXISTS fin_bank_lines_feed_txn_idx`);
    await q(`ALTER TABLE fin_bank_lines DROP COLUMN IF EXISTS feed_txn_id`);
    await q(`DROP TABLE IF EXISTS fin_bank_feed_txns`);
    await q(`DROP TABLE IF EXISTS fin_bank_feeds`);
    await q(`ALTER TABLE fin_bank_statements DROP CONSTRAINT IF EXISTS fin_bank_statements_source_check`);
    await q(`ALTER TABLE fin_bank_statements DROP COLUMN IF EXISTS source`);
    await q(`ALTER TABLE scm_vendor_invoices DROP CONSTRAINT IF EXISTS scm_vendor_invoices_source_check`);
    await q(`
      ALTER TABLE scm_vendor_invoices ADD CONSTRAINT scm_vendor_invoices_source_check
        CHECK (source IN ('portal','manual','email','integration'))
    `);
  }
}
