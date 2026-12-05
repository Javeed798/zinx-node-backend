import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationWaitingExecutions1740000013300 implements MigrationInterface {
  name = 'AutomationWaitingExecutions1740000013300';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check`,
    );
    await queryRunner.query(
      `ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
         CHECK (status IN ('running','waiting','success','error','cancelled'))`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS automation_executions_waiting_idx
         ON automation_executions (workspace_id, started_at DESC) WHERE status = 'waiting'`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS automation_executions_waiting_idx`);
    await queryRunner.query(`UPDATE automation_executions SET status = 'cancelled' WHERE status = 'waiting'`);
    await queryRunner.query(
      `ALTER TABLE automation_executions DROP CONSTRAINT IF EXISTS automation_executions_status_check`,
    );
    await queryRunner.query(
      `ALTER TABLE automation_executions ADD CONSTRAINT automation_executions_status_check
         CHECK (status IN ('running','success','error','cancelled'))`,
    );
  }
}
