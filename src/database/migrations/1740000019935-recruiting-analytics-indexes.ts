import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Every analytics and dashboard query filters applications by workspace and application date;
 * without this index those queries read the whole workspace once a pipeline holds 100k+ rows.
 */
export class RecruitingAnalyticsIndexes1740000019935 implements MigrationInterface {
  name = 'RecruitingAnalyticsIndexes1740000019935';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS ats_applications_ws_applied_idx ON ats_applications (workspace_id, applied_at DESC)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS ats_applications_ws_applied_idx`);
  }
}
