import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Supplier quality: non-conformance reports can point at the supplier, receipt, purchase
 * order and receiving inspection they came from, and supplier corrective action requests
 * (SCARs) track the supplier's root cause and fix through review and effectiveness checks.
 */
export class SupplierQuality1740000021550 implements MigrationInterface {
  name = 'SupplierQuality1740000021550';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE mfg_ncrs
        ADD COLUMN IF NOT EXISTS vendor_id     uuid REFERENCES scm_vendors(id),
        ADD COLUMN IF NOT EXISTS po_id         uuid REFERENCES scm_purchase_orders(id),
        ADD COLUMN IF NOT EXISTS grn_id        uuid REFERENCES scm_goods_receipts(id),
        ADD COLUMN IF NOT EXISTS grn_line_id   uuid REFERENCES scm_grn_lines(id),
        ADD COLUMN IF NOT EXISTS inspection_id uuid REFERENCES scm_inspections(id)`);
    await q(`CREATE INDEX IF NOT EXISTS mfg_ncrs_vendor_idx ON mfg_ncrs (workspace_id, vendor_id) WHERE vendor_id IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS mfg_ncrs_grn_line_idx ON mfg_ncrs (grn_line_id) WHERE grn_line_id IS NOT NULL AND status <> 'cancelled'`);

    await q(`
      CREATE TABLE scm_supplier_cars (
        id                 uuid PRIMARY KEY,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        number             text NOT NULL,
        vendor_id          uuid NOT NULL REFERENCES scm_vendors(id),
        ncr_id             uuid REFERENCES mfg_ncrs(id),
        title              text NOT NULL,
        description        text,
        severity           text NOT NULL DEFAULT 'major' CHECK (severity IN ('minor','major','critical')),
        status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','responded','verifying','closed','cancelled')),
        response_due       date NOT NULL,
        root_cause         text,
        containment        text,
        corrective_action  text,
        preventive_action  text,
        responded_at       timestamptz,
        responded_by       uuid REFERENCES core_users(id),
        responded_via      text CHECK (responded_via IS NULL OR responded_via IN ('portal','internal')),
        review_note        text,
        reviewed_by        uuid REFERENCES core_users(id),
        reviewed_at        timestamptz,
        rejections         integer NOT NULL DEFAULT 0,
        verify_by          date,
        effective          boolean,
        verification_note  text,
        verified_by        uuid REFERENCES core_users(id),
        verified_at        timestamptz,
        owner_user_id      uuid REFERENCES core_users(id),
        created_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        closed_at          timestamptz,
        UNIQUE (workspace_id, number)
      )`);
    await q(`CREATE INDEX scm_supplier_cars_vendor_idx ON scm_supplier_cars (workspace_id, vendor_id, status)`);
    await q(`CREATE INDEX scm_supplier_cars_ncr_idx ON scm_supplier_cars (ncr_id) WHERE ncr_id IS NOT NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON scm_supplier_cars TO zinx_app;
        END IF;
      END $$`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS scm_supplier_cars`);
    await q(`DROP INDEX IF EXISTS mfg_ncrs_grn_line_idx`);
    await q(`DROP INDEX IF EXISTS mfg_ncrs_vendor_idx`);
    await q(`ALTER TABLE mfg_ncrs DROP COLUMN IF EXISTS inspection_id, DROP COLUMN IF EXISTS grn_line_id, DROP COLUMN IF EXISTS grn_id,
             DROP COLUMN IF EXISTS po_id, DROP COLUMN IF EXISTS vendor_id`);
  }
}
