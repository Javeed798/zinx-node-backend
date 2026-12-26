import type { MigrationInterface, QueryRunner } from 'typeorm';

/** One-time candidate tokens (email verification, password reset) and job view tracking. */
export class RecruitingCandidateTokens1740000013900 implements MigrationInterface {
  name = 'RecruitingCandidateTokens1740000013900';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE ats_candidate_tokens (
        id           uuid PRIMARY KEY,
        account_id   uuid NOT NULL REFERENCES ats_candidate_accounts(id),
        purpose      text NOT NULL,
        token_hash   text NOT NULL,
        expires_at   timestamptz NOT NULL,
        used_at      timestamptz,
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_candidate_tokens_purpose_check CHECK (purpose IN ('verify_email','password_reset'))
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX ats_candidate_tokens_hash_idx ON ats_candidate_tokens (token_hash)`);
    await queryRunner.query(`CREATE INDEX ats_candidate_tokens_account_idx ON ats_candidate_tokens (account_id, purpose)`);
    await queryRunner.query(`
      CREATE TABLE ats_job_views (
        job_id      uuid NOT NULL REFERENCES ats_jobs(id),
        day         date NOT NULL DEFAULT current_date,
        views       integer NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, day)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_job_views`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_candidate_tokens`);
  }
}
