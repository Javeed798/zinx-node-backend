import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `ats_applications.withdrawn_by`: who withdrew an application. A candidate's withdrawal is
 * final for staff (only re-applying reopens it); one a recruiter recorded stays reversible.
 * Backfilled from the audit trail: the portal records `withdrawn` events by the candidate.
 */
export class RecruitingWithdrawnBy1740000019600 implements MigrationInterface {
  name = 'RecruitingWithdrawnBy1740000019600';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE ats_applications
        ADD COLUMN IF NOT EXISTS withdrawn_by text
          CONSTRAINT ats_applications_withdrawn_by_check CHECK (withdrawn_by IN ('candidate', 'staff'))
    `);
    await queryRunner.query(`
      UPDATE ats_applications a
         SET withdrawn_by = CASE
               WHEN EXISTS (SELECT 1 FROM ats_application_events e
                             WHERE e.application_id = a.id AND e.type = 'withdrawn' AND e.actor_type = 'candidate'
                               AND e.created_at >= a.withdrawn_at - interval '1 minute')
               THEN 'candidate' ELSE 'staff' END
       WHERE a.status = 'withdrawn' AND a.withdrawn_by IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ats_applications DROP COLUMN IF EXISTS withdrawn_by`);
  }
}
