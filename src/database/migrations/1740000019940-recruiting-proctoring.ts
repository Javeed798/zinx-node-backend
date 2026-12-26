import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Camera proctoring for assessments.
 *  - `ats_assessment_invites.proctoring`: the candidate's recorded consent and device facts
 *    (camera granted/denied/unavailable, screen count) for this attempt.
 *  - `ats_proctor_snapshots`: webcam stills taken during the attempt (periodically, and when the
 *    in-browser detector flags no face / several faces / looking away). Images live in object
 *    storage; rows hold metadata only and are purged on retention or candidate erasure.
 */
export class RecruitingProctoring1740000019940 implements MigrationInterface {
  name = 'RecruitingProctoring1740000019940';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE ats_assessment_invites ADD COLUMN IF NOT EXISTS proctoring jsonb NOT NULL DEFAULT '{}'::jsonb`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_proctor_snapshots (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        invite_id     uuid NOT NULL REFERENCES ats_assessment_invites(id) ON DELETE CASCADE,
        storage_key   text NOT NULL,
        mime_type     text NOT NULL,
        size_bytes    integer NOT NULL,
        reason        text NOT NULL,
        faces         smallint,
        question_id   uuid,
        taken_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_proctor_snapshots_reason_check CHECK (reason IN ('interval','no_face','multiple_faces','looking_away','consent')),
        CONSTRAINT ats_proctor_snapshots_size_check CHECK (size_bytes BETWEEN 1 AND 1048576)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_proctor_snapshots_invite_idx ON ats_proctor_snapshots (invite_id, taken_at)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_proctor_snapshots_retention_idx ON ats_proctor_snapshots (workspace_id, taken_at)`);
    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ats_proctor_snapshots TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_proctor_snapshots`);
    await queryRunner.query(`ALTER TABLE ats_assessment_invites DROP COLUMN IF EXISTS proctoring`);
  }
}
