import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationCronSchedules1740000022900 implements MigrationInterface {
  name = 'AutomationCronSchedules1740000022900';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE automation_workflows
        ADD COLUMN IF NOT EXISTS schedule_cron text,
        ADD COLUMN IF NOT EXISTS schedule_timezone text,
        ADD COLUMN IF NOT EXISTS next_run_at timestamptz
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS automation_workflows_next_run_idx
        ON automation_workflows (next_run_at)
        WHERE schedule_cron IS NOT NULL AND deleted_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS automation_workflows_next_run_idx`);
    await queryRunner.query(`
      ALTER TABLE automation_workflows
        DROP COLUMN IF EXISTS next_run_at,
        DROP COLUMN IF EXISTS schedule_timezone,
        DROP COLUMN IF EXISTS schedule_cron
    `);
  }
}
