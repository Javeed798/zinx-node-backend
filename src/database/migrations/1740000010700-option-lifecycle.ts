import type { MigrationInterface, QueryRunner } from 'typeorm';

export class OptionLifecycle1740000010700 implements MigrationInterface {
  name = 'OptionLifecycle1740000010700';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE cfg_options
        ADD COLUMN IF NOT EXISTS lifecycle_status text NOT NULL DEFAULT 'active'
    `);
    await queryRunner.query(`
      ALTER TABLE cfg_options
        DROP CONSTRAINT IF EXISTS cfg_options_lifecycle_status_check
    `);
    await queryRunner.query(`
      ALTER TABLE cfg_options
        ADD CONSTRAINT cfg_options_lifecycle_status_check
        CHECK (lifecycle_status IN ('active', 'inactive', 'pending'))
    `);
    await queryRunner.query(`
      UPDATE cfg_options SET lifecycle_status = 'active' WHERE lifecycle_status IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE cfg_options DROP CONSTRAINT IF EXISTS cfg_options_lifecycle_status_check
    `);
    await queryRunner.query(`
      ALTER TABLE cfg_options DROP COLUMN IF EXISTS lifecycle_status
    `);
  }
}
