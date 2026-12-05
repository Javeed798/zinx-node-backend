import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TaskCommentsAttachments1740000012400 implements MigrationInterface {
  name = 'TaskCommentsAttachments1740000012400';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE prj_task_comments (
        id          uuid PRIMARY KEY,
        task_id     uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        author_id   uuid NOT NULL REFERENCES core_users(id),
        body        text NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_comments_body_check CHECK (char_length(trim(body)) > 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX prj_task_comments_task_idx ON prj_task_comments (task_id, created_at)
    `);

    await queryRunner.query(`
      CREATE TABLE prj_task_attachments (
        id          uuid PRIMARY KEY,
        task_id     uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        file_id     uuid NOT NULL REFERENCES storage_files(id) ON DELETE CASCADE,
        attached_by uuid NOT NULL REFERENCES core_users(id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_attachments_unique UNIQUE (task_id, file_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX prj_task_attachments_task_idx ON prj_task_attachments (task_id, created_at DESC)
    `);

    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON prj_task_comments TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON prj_task_attachments TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_task_attachments`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_task_comments`);
  }
}
