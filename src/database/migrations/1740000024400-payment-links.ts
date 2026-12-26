import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Online payments: Stripe and Razorpay payment links for invoices and accepted quotes.
 *
 * - sls_payment_gateways holds each workspace's provider keys, encrypted; the webhook token addresses
 *   the workspace's webhook endpoint so the handler knows which signing secret to check.
 * - sls_payment_links is one shareable link per invoice (created by staff, or when a customer pays a quote).
 * - sls_payment_attempts is every checkout started from a link, with the provider's session and payment ids.
 * - Payments settled online are recorded as method `online`, and invoices remember the quote they bill.
 */
export class PaymentLinks1740000024400 implements MigrationInterface {
  name = 'PaymentLinks1740000024400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE sls_payment_gateways (
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        organization_id      uuid NOT NULL REFERENCES core_organizations(id),
        provider             text NOT NULL,
        enabled              boolean NOT NULL DEFAULT true,
        key_id               text NOT NULL,
        secret_enc           text NOT NULL,
        webhook_secret_enc   text,
        webhook_token        uuid NOT NULL,
        currencies           text[],
        updated_by           uuid REFERENCES core_users(id),
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace_id, provider),
        CONSTRAINT sls_payment_gateways_provider_check CHECK (provider IN ('stripe','razorpay'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_payment_gateways_token_idx ON sls_payment_gateways (webhook_token)`);

    await q(`
      CREATE TABLE sls_payment_links (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        token            uuid NOT NULL,
        invoice_id       uuid NOT NULL REFERENCES crm_invoices(id),
        quote_id         uuid REFERENCES crm_quotes(id),
        status           text NOT NULL DEFAULT 'open',
        paid_at          timestamptz,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_payment_links_status_check CHECK (status IN ('open','paid','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_payment_links_token_idx ON sls_payment_links (token)`);
    await q(`CREATE INDEX sls_payment_links_invoice_idx ON sls_payment_links (invoice_id, created_at DESC)`);

    await q(`
      CREATE TABLE sls_payment_attempts (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        link_id       uuid NOT NULL REFERENCES sls_payment_links(id),
        invoice_id    uuid NOT NULL REFERENCES crm_invoices(id),
        provider      text NOT NULL,
        provider_ref  text NOT NULL,
        payment_ref   text,
        amount        numeric(18,2) NOT NULL,
        currency      text NOT NULL,
        status        text NOT NULL DEFAULT 'started',
        payment_id    uuid REFERENCES sls_payments(id),
        error         text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_payment_attempts_status_check CHECK (status IN ('started','paid','failed','unapplied'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_payment_attempts_ref_idx ON sls_payment_attempts (provider, provider_ref)`);
    await q(`CREATE INDEX sls_payment_attempts_link_idx ON sls_payment_attempts (link_id, created_at DESC)`);

    await q(`ALTER TABLE sls_payments DROP CONSTRAINT IF EXISTS sls_payments_method_check`);
    await q(`ALTER TABLE sls_payments ADD CONSTRAINT sls_payments_method_check
               CHECK (method IN ('bank_transfer','upi','card','cash','cheque','other','credit_note','online'))`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN quote_id uuid REFERENCES crm_quotes(id)`);
    await q(`CREATE UNIQUE INDEX crm_invoices_quote_idx ON crm_invoices (quote_id) WHERE quote_id IS NOT NULL AND status <> 'void' AND deleted_at IS NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON sls_payment_gateways, sls_payment_links, sls_payment_attempts TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS crm_invoices_quote_idx`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS quote_id`);
    await q(`DELETE FROM sls_payments WHERE method = 'online'`);
    await q(`ALTER TABLE sls_payments DROP CONSTRAINT IF EXISTS sls_payments_method_check`);
    await q(`ALTER TABLE sls_payments ADD CONSTRAINT sls_payments_method_check
               CHECK (method IN ('bank_transfer','upi','card','cash','cheque','other','credit_note'))`);
    await q(`DROP TABLE IF EXISTS sls_payment_attempts`);
    await q(`DROP TABLE IF EXISTS sls_payment_links`);
    await q(`DROP TABLE IF EXISTS sls_payment_gateways`);
  }
}
