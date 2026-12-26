import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Trigram indexes for the Supply pickers and list searches. They search with `ILIKE '%term%'`,
 * which a btree cannot serve; `gin_trgm_ops` lets each OR'd column use its own index (BitmapOr)
 * instead of scanning the table on every keystroke.
 */
const INDEXES: readonly [name: string, table: string, column: string][] = [
  ['scm_items_name_trgm_idx', 'scm_items', 'name'],
  ['scm_items_sku_trgm_idx', 'scm_items', 'sku'],
  ['scm_items_item_code_trgm_idx', 'scm_items', 'item_code'],
  ['scm_vendors_name_trgm_idx', 'scm_vendors', 'name'],
  ['scm_vendors_code_trgm_idx', 'scm_vendors', 'code'],
  ['scm_vendors_email_trgm_idx', 'scm_vendors', 'email'],
  ['peo_assets_name_trgm_idx', 'peo_assets', 'name'],
  ['peo_assets_asset_tag_trgm_idx', 'peo_assets', 'asset_tag'],
  ['peo_assets_serial_trgm_idx', 'peo_assets', 'serial_number'],
  ['scm_requisitions_title_trgm_idx', 'scm_requisitions', 'title'],
];

export class SupplySearchTrigram1740000019800 implements MigrationInterface {
  name = 'SupplySearchTrigram1740000019800';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    for (const [name, table, column] of INDEXES) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} USING gin (${column} gin_trgm_ops)`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const [name] of [...INDEXES].reverse()) {
      await queryRunner.query(`DROP INDEX IF EXISTS ${name}`);
    }
  }
}
