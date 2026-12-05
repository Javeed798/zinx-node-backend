import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceStorageFiles1740000012200 implements MigrationInterface {
  name = 'WorkspaceStorageFiles1740000012200';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE storage_files (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        object_key    text NOT NULL,
        file_name     text NOT NULL,
        mime_type     text NOT NULL,
        size_bytes    bigint NOT NULL,
        category      text NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT storage_files_category_check
          CHECK (category IN ('image', 'video', 'audio', 'document', 'archive', 'other'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX storage_files_workspace_created_idx
        ON storage_files (workspace_id, created_at DESC)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX storage_files_object_key_idx ON storage_files (object_key)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS storage_files`);
  }
}
