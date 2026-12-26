import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * File sharing in the interview room.
 * - `ats_room_files`: one row per uploaded file. Uploads are staged over HTTP and become visible
 *   only when shared over the room socket, which records the channel (`all` or `panel`) and the
 *   chat message that carries it. Staged files nobody shared are purged.
 * - `ats_room_messages.sender_name` becomes nullable: erasing a candidate blanks their name on
 *   their chat messages, which the NOT NULL constraint rejected.
 */
export class RecruitingRoomFiles1740000019920 implements MigrationInterface {
  name = 'RecruitingRoomFiles1740000019920';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_room_files (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        interview_id   uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        uploader_type  text NOT NULL,
        uploader_id    uuid,
        uploader_name  text,
        status         text NOT NULL DEFAULT 'staged',
        channel        text,
        message_id     uuid REFERENCES ats_room_messages(id) ON DELETE SET NULL,
        storage_key    text,
        file_name      text NOT NULL,
        mime_type      text NOT NULL,
        size_bytes     integer NOT NULL,
        sha256         text,
        created_at     timestamptz NOT NULL DEFAULT now(),
        shared_at      timestamptz,
        removed_at     timestamptz,
        removed_by     uuid,
        CONSTRAINT ats_room_files_uploader_check CHECK (uploader_type IN ('user','candidate')),
        CONSTRAINT ats_room_files_status_check CHECK (status IN ('staged','shared','removed')),
        CONSTRAINT ats_room_files_channel_check CHECK (channel IS NULL OR channel IN ('all','panel')),
        CONSTRAINT ats_room_files_shared_check CHECK (status <> 'shared' OR (channel IS NOT NULL AND storage_key IS NOT NULL))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_room_files_interview_idx ON ats_room_files (interview_id, created_at)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_room_files_staged_idx ON ats_room_files (created_at) WHERE status = 'staged'`);
    await q(`ALTER TABLE ats_room_messages ALTER COLUMN sender_name DROP NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_room_files`);
  }
}
