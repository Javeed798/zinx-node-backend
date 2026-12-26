import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Interview room extras (chunked recordings, one code pad per interview) and per-workspace recruiting settings. */
export class RecruitingRoomSettings1740000019000 implements MigrationInterface {
  name = 'RecruitingRoomSettings1740000019000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ats_recordings ADD COLUMN IF NOT EXISTS chunks jsonb NOT NULL DEFAULT '[]'::jsonb`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS ats_code_sessions_interview_uidx ON ats_code_sessions (interview_id) WHERE interview_id IS NOT NULL`,
    );
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS ats_recordings_interview_idx ON ats_recordings (interview_id)`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ats_workspace_settings (
        workspace_id              uuid PRIMARY KEY REFERENCES core_workspaces(id),
        recording_retention_days  integer NOT NULL DEFAULT 90,
        waiting_room              boolean NOT NULL DEFAULT true,
        allow_recording           boolean NOT NULL DEFAULT true,
        feedback_due_hours        integer NOT NULL DEFAULT 24,
        hide_feedback_until_submitted boolean NOT NULL DEFAULT true,
        offer_approval_required   boolean NOT NULL DEFAULT true,
        comms                     jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by                uuid REFERENCES core_users(id),
        updated_at                timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_ws_settings_retention_check CHECK (recording_retention_days BETWEEN 1 AND 3650)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_workspace_settings`);
    await queryRunner.query(`DROP INDEX IF EXISTS ats_recordings_interview_idx`);
    await queryRunner.query(`DROP INDEX IF EXISTS ats_code_sessions_interview_uidx`);
    await queryRunner.query(`ALTER TABLE ats_recordings DROP COLUMN IF EXISTS chunks`);
  }
}
