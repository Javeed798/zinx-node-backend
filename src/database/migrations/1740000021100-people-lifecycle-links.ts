import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Employee lifecycle wiring: offboarding records the exit it scheduled and what the exit
 * actually did (access revoked, work handed over, ...), so a future last working day can
 * be applied by the daily pass and HR can see the outcome on the process. Approved leave is
 * linked onto the attendance register.
 */
export class PeopleLifecycleLinks1740000021100 implements MigrationInterface {
  name = 'PeopleLifecycleLinks1740000021100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE peo_workflows
        ADD COLUMN IF NOT EXISTS exit_status text,
        ADD COLUMN IF NOT EXISTS exit_applied_at timestamptz,
        ADD COLUMN IF NOT EXISTS exit_report jsonb
    `);
    await queryRunner.query(`
      ALTER TABLE peo_workflows DROP CONSTRAINT IF EXISTS peo_workflows_exit_status_check
    `);
    await queryRunner.query(`
      ALTER TABLE peo_workflows
        ADD CONSTRAINT peo_workflows_exit_status_check
          CHECK (exit_status IS NULL OR exit_status IN ('terminated', 'inactive'))
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS peo_workflows_exit_due_idx
        ON peo_workflows (last_working_day)
        WHERE kind = 'offboarding' AND exit_status IS NOT NULL AND exit_applied_at IS NULL AND deleted_at IS NULL
    `);
    // Approved leave shows on the attendance register; the link lets a cancellation take it back.
    await queryRunner.query(`
      ALTER TABLE peo_attendance_records
        ADD COLUMN IF NOT EXISTS leave_request_id uuid REFERENCES peo_leave_requests(id) ON DELETE SET NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS peo_att_records_leave_idx ON peo_attendance_records (leave_request_id) WHERE leave_request_id IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS peo_att_records_leave_idx`);
    await queryRunner.query(`ALTER TABLE peo_attendance_records DROP COLUMN IF EXISTS leave_request_id`);
    await queryRunner.query(`DROP INDEX IF EXISTS peo_workflows_exit_due_idx`);
    await queryRunner.query(`ALTER TABLE peo_workflows DROP CONSTRAINT IF EXISTS peo_workflows_exit_status_check`);
    await queryRunner.query(`
      ALTER TABLE peo_workflows
        DROP COLUMN IF EXISTS exit_report,
        DROP COLUMN IF EXISTS exit_applied_at,
        DROP COLUMN IF EXISTS exit_status
    `);
  }
}
