import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 3: tax localization — GST/VAT/US nexus settings, HSN on items,
 * invoice place of supply and e-invoice/e-way fields, return boxes.
 */
export class TaxEngine1740000027100 implements MigrationInterface {
  name = 'TaxEngine1740000027100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_tax_settings (
        workspace_id        uuid PRIMARY KEY REFERENCES core_workspaces(id),
        regime              text NOT NULL DEFAULT 'IN',
        gstin               text,
        legal_name          text,
        home_state          text NOT NULL DEFAULT 'KA',
        home_country        char(2) NOT NULL DEFAULT 'IN',
        origin_postcode     text,
        einvoice_enabled    boolean NOT NULL DEFAULT true,
        eway_enabled        boolean NOT NULL DEFAULT true,
        eway_threshold      numeric(14,2) NOT NULL DEFAULT 50000,
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_tax_settings_regime_check CHECK (regime IN ('IN','EU','US','GB'))
      )
    `);

    await q(`
      CREATE TABLE fin_tax_nexus (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        country             char(2) NOT NULL,
        region              text NOT NULL,
        registered          boolean NOT NULL DEFAULT true,
        tax_id              text,
        rate                numeric(8,4) NOT NULL DEFAULT 0,
        created_at          timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, country, region)
      )
    `);

    await q(`ALTER TABLE scm_items ADD COLUMN IF NOT EXISTS hsn_code text`);
    await q(`ALTER TABLE scm_items ADD COLUMN IF NOT EXISTS tax_class text NOT NULL DEFAULT 'standard'`);
    await q(`ALTER TABLE crm_companies ADD COLUMN IF NOT EXISTS tax_region text`);
    await q(`ALTER TABLE crm_companies ADD COLUMN IF NOT EXISTS tax_country char(2)`);

    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS hsn_code text`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS cgst_amount numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS sgst_amount numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS igst_amount numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS vat_amount numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS sales_tax_amount numeric(18,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE sls_invoice_lines ADD COLUMN IF NOT EXISTS place_of_supply text`);

    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS place_of_supply text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS supply_type text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS tax_regime text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS irn text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS irn_ack_no text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS irn_ack_at timestamptz`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS einvoice_status text NOT NULL DEFAULT 'none'`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS einvoice_qr text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS eway_bill_no text`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS eway_valid_until date`);
    await q(`ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS reverse_charge boolean NOT NULL DEFAULT false`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS crm_invoices_irn_idx ON crm_invoices (workspace_id, irn) WHERE irn IS NOT NULL`);

    await q(`ALTER TABLE fin_tax_returns ADD COLUMN IF NOT EXISTS regime text`);
    await q(`ALTER TABLE fin_tax_returns ADD COLUMN IF NOT EXISTS boxes jsonb NOT NULL DEFAULT '{}'::jsonb`);
    await q(`ALTER TABLE fin_tax_returns ADD COLUMN IF NOT EXISTS invoice_output numeric(18,2)`);
    await q(`ALTER TABLE fin_tax_returns ADD COLUMN IF NOT EXISTS invoice_input numeric(18,2)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_tax_settings, fin_tax_nexus TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP INDEX IF EXISTS crm_invoices_irn_idx`);
    await q(`ALTER TABLE fin_tax_returns DROP COLUMN IF EXISTS invoice_input`);
    await q(`ALTER TABLE fin_tax_returns DROP COLUMN IF EXISTS invoice_output`);
    await q(`ALTER TABLE fin_tax_returns DROP COLUMN IF EXISTS boxes`);
    await q(`ALTER TABLE fin_tax_returns DROP COLUMN IF EXISTS regime`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS reverse_charge`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS eway_valid_until`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS eway_bill_no`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS einvoice_qr`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS einvoice_status`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS irn_ack_at`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS irn_ack_no`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS irn`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS tax_regime`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS supply_type`);
    await q(`ALTER TABLE crm_invoices DROP COLUMN IF EXISTS place_of_supply`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS place_of_supply`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS sales_tax_amount`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS vat_amount`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS igst_amount`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS sgst_amount`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS cgst_amount`);
    await q(`ALTER TABLE sls_invoice_lines DROP COLUMN IF EXISTS hsn_code`);
    await q(`ALTER TABLE crm_companies DROP COLUMN IF EXISTS tax_country`);
    await q(`ALTER TABLE crm_companies DROP COLUMN IF EXISTS tax_region`);
    await q(`ALTER TABLE scm_items DROP COLUMN IF EXISTS tax_class`);
    await q(`ALTER TABLE scm_items DROP COLUMN IF EXISTS hsn_code`);
    await q(`DROP TABLE IF EXISTS fin_tax_nexus`);
    await q(`DROP TABLE IF EXISTS fin_tax_settings`);
  }
}
