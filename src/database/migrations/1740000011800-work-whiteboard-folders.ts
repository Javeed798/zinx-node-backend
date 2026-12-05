import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkWhiteboardFolders1740000011800 implements MigrationInterface {
  name = 'WorkWhiteboardFolders1740000011800';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE work_whiteboard_folders (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        color         text NOT NULL DEFAULT '#6366F1',
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE INDEX work_whiteboard_folders_workspace_idx
        ON work_whiteboard_folders (workspace_id)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      ALTER TABLE work_whiteboards
        ADD COLUMN folder_id uuid REFERENCES work_whiteboard_folders(id),
        ADD COLUMN starred boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      CREATE INDEX work_whiteboards_folder_idx
        ON work_whiteboards (workspace_id, folder_id)
        WHERE deleted_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE work_whiteboards DROP COLUMN IF EXISTS folder_id`);
    await queryRunner.query(`ALTER TABLE work_whiteboards DROP COLUMN IF EXISTS starred`);
    await queryRunner.query(`DROP TABLE IF EXISTS work_whiteboard_folders`);
  }
}
