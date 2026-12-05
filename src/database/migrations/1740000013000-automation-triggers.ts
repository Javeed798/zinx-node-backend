import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationTriggers1740000013000 implements MigrationInterface {
  name = 'AutomationTriggers1740000013000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS webhook_token text`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS schedule_interval_minutes int`);
    await q(`ALTER TABLE automation_workflows ADD COLUMN IF NOT EXISTS last_scheduled_at timestamptz`);
    await q(
      `CREATE UNIQUE INDEX IF NOT EXISTS automation_workflows_webhook_token_idx ON automation_workflows (webhook_token) WHERE webhook_token IS NOT NULL`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS automation_workflows_webhook_token_idx`);
    await queryRunner.query(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS last_scheduled_at`);
    await queryRunner.query(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS schedule_interval_minutes`);
    await queryRunner.query(`ALTER TABLE automation_workflows DROP COLUMN IF EXISTS webhook_token`);
  }
}
