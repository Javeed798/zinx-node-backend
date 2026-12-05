import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TaskCustomFields1740000011100 implements MigrationInterface {
  name = 'TaskCustomFields1740000011100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE prj_tasks
        ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE prj_tasks DROP COLUMN IF EXISTS custom_fields`);
  }
}
