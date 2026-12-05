import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Company notes / about text — used by CRM company API and UI. */
export class CrmCompanyDescription1740000011600 implements MigrationInterface {
  name = 'CrmCompanyDescription1740000011600';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE crm_companies
        ADD COLUMN IF NOT EXISTS description text
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE crm_companies
        DROP COLUMN IF EXISTS description
    `);
  }
}
