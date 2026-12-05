import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationUsageLimits1740000013200 implements MigrationInterface {
  name = 'AutomationUsageLimits1740000013200';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE core_workspace_products
         SET limits = limits || '{"runsPerMonth":25000}'::jsonb
       WHERE product_key = 'aut'
         AND (limits->>'runsPerMonth') IS NULL
    `);
  }

  async down(_queryRunner: QueryRunner): Promise<void> {
    /* non-destructive */
  }
}
