import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Payables: vendor credit notes applied against open invoices, and payment runs that
 * pay everything due in one batch (netting the vendor's open credits first).
 *
 * A credit application moves `amount_paid` on both documents; it posts nothing to the
 * ledger because the invoice and the credit note are each already posted against AP.
 */
export class Payables1740000021000 implements MigrationInterface {
  name = 'Payables1740000021000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE scm_payment_runs (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        number           text NOT NULL,
        status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','executed','cancelled')),
        pay_date         date NOT NULL,
        due_by           date NOT NULL,
        method           text NOT NULL DEFAULT 'bank_transfer',
        currency         text NOT NULL,
        vendor_id        uuid REFERENCES scm_vendors(id),
        include_credits  boolean NOT NULL DEFAULT true,
        total            numeric(18,2) NOT NULL DEFAULT 0,
        credits_applied  numeric(18,2) NOT NULL DEFAULT 0,
        invoice_count    integer NOT NULL DEFAULT 0,
        vendor_count     integer NOT NULL DEFAULT 0,
        notes            text,
        created_by       uuid,
        executed_at      timestamptz,
        executed_by      uuid,
        cancelled_at     timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, number)
      )`);
    await q(`CREATE INDEX scm_payment_runs_ws_idx ON scm_payment_runs (workspace_id, status, created_at DESC)`);

    await q(`
      CREATE TABLE scm_payment_run_items (
        id           uuid PRIMARY KEY,
        run_id       uuid NOT NULL REFERENCES scm_payment_runs(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        vendor_id    uuid NOT NULL REFERENCES scm_vendors(id),
        invoice_id   uuid NOT NULL REFERENCES scm_vendor_invoices(id),
        outstanding  numeric(18,2) NOT NULL,
        credit       numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
        credits      jsonb NOT NULL DEFAULT '[]'::jsonb,
        amount       numeric(18,2) NOT NULL CHECK (amount >= 0),
        selected     boolean NOT NULL DEFAULT true,
        payment_id   uuid,
        UNIQUE (run_id, invoice_id)
      )`);
    await q(`CREATE INDEX scm_payment_run_items_invoice_idx ON scm_payment_run_items (invoice_id)`);

    await q(`
      CREATE TABLE scm_credit_applications (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        credit_note_id  uuid NOT NULL REFERENCES scm_vendor_invoices(id),
        invoice_id      uuid NOT NULL REFERENCES scm_vendor_invoices(id),
        vendor_id       uuid NOT NULL REFERENCES scm_vendors(id),
        amount          numeric(18,2) NOT NULL CHECK (amount > 0),
        currency        text NOT NULL,
        payment_run_id  uuid REFERENCES scm_payment_runs(id),
        status          text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','reversed')),
        applied_by      uuid,
        applied_at      timestamptz NOT NULL DEFAULT now(),
        reversed_by     uuid,
        reversed_at     timestamptz,
        reverse_reason  text,
        CHECK (credit_note_id <> invoice_id)
      )`);
    await q(`CREATE INDEX scm_credit_applications_credit_idx ON scm_credit_applications (credit_note_id) WHERE status = 'applied'`);
    await q(`CREATE INDEX scm_credit_applications_invoice_idx ON scm_credit_applications (invoice_id) WHERE status = 'applied'`);

    await q(`ALTER TABLE scm_payments ADD COLUMN IF NOT EXISTS payment_run_id uuid REFERENCES scm_payment_runs(id)`);
    await q(`CREATE INDEX IF NOT EXISTS scm_payments_run_idx ON scm_payments (payment_run_id) WHERE payment_run_id IS NOT NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON scm_payment_runs, scm_payment_run_items, scm_credit_applications TO zinx_app;
        END IF;
      END $$`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE scm_payments DROP COLUMN IF EXISTS payment_run_id`);
    await q(`DROP TABLE IF EXISTS scm_credit_applications`);
    await q(`DROP TABLE IF EXISTS scm_payment_run_items`);
    await q(`DROP TABLE IF EXISTS scm_payment_runs`);
  }
}
