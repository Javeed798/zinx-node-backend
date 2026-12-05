import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Pending employees, login gate until onboarding completes. */
export class EmployeeProvisioning1740000010500 implements MigrationInterface {
  name = 'EmployeeProvisioning1740000010500';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_users
        ADD COLUMN IF NOT EXISTS login_enabled boolean NOT NULL DEFAULT true
    `);

    await queryRunner.query(`
      ALTER TABLE peo_employees DROP CONSTRAINT IF EXISTS peo_employees_status_check
    `);
    await queryRunner.query(`
      ALTER TABLE peo_employees
        ADD CONSTRAINT peo_employees_status_check
          CHECK (status IN ('pending', 'active', 'inactive', 'on_leave', 'terminated'))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE peo_employees SET status = 'inactive' WHERE status = 'pending'
    `);
    await queryRunner.query(`
      ALTER TABLE peo_employees DROP CONSTRAINT IF EXISTS peo_employees_status_check
    `);
    await queryRunner.query(`
      ALTER TABLE peo_employees
        ADD CONSTRAINT peo_employees_status_check
          CHECK (status IN ('active', 'inactive', 'on_leave', 'terminated'))
    `);
    await queryRunner.query(`
      ALTER TABLE core_users DROP COLUMN IF EXISTS login_enabled
    `);
  }
}
