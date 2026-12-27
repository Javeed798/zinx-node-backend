import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PosStoreDesk1740000026800 implements MigrationInterface {
  name = 'PosStoreDesk1740000026800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS discount numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS note text`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS voided_at timestamptz`);
    await q(`ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS voided_by uuid REFERENCES core_users(id)`);
    await q(`ALTER TABLE pos_sessions ADD COLUMN IF NOT EXISTS close_note text`);

    await q(`ALTER TABLE shp_settings ADD COLUMN IF NOT EXISTS tax_rate numeric(6,3) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE shp_settings ADD COLUMN IF NOT EXISTS shipping_fee numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS tax numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS shipping numeric(14,2) NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE shp_orders ADD COLUMN IF NOT EXISTS note text`);

    await q(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shp_settings_tax_rate_check') THEN
          ALTER TABLE shp_settings ADD CONSTRAINT shp_settings_tax_rate_check CHECK (tax_rate >= 0 AND tax_rate <= 100);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shp_settings_shipping_check') THEN
          ALTER TABLE shp_settings ADD CONSTRAINT shp_settings_shipping_check CHECK (shipping_fee >= 0);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_orders_discount_check') THEN
          ALTER TABLE pos_orders ADD CONSTRAINT pos_orders_discount_check CHECK (discount >= 0);
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE pos_orders DROP CONSTRAINT IF EXISTS pos_orders_discount_check`);
    await q(`ALTER TABLE shp_settings DROP CONSTRAINT IF EXISTS shp_settings_tax_rate_check`);
    await q(`ALTER TABLE shp_settings DROP CONSTRAINT IF EXISTS shp_settings_shipping_check`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS discount`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS note`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS voided_at`);
    await q(`ALTER TABLE pos_orders DROP COLUMN IF EXISTS voided_by`);
    await q(`ALTER TABLE pos_sessions DROP COLUMN IF EXISTS close_note`);
    await q(`ALTER TABLE shp_settings DROP COLUMN IF EXISTS tax_rate`);
    await q(`ALTER TABLE shp_settings DROP COLUMN IF EXISTS shipping_fee`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS tax`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS shipping`);
    await q(`ALTER TABLE shp_orders DROP COLUMN IF EXISTS note`);
  }
}
