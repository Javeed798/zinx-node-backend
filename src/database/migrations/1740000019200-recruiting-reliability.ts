import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Reliability primitives for the recruiting platform:
 * - `platform_job_leases`: cluster-wide singleton leases + last-run telemetry for background jobs.
 * - `ats_mail_outbox`: transactional outbox for every outbound recruiting email, with retries,
 *   exponential backoff, scheduled sends and crash-safe claiming (`FOR UPDATE SKIP LOCKED`).
 */
export class RecruitingReliability1740000019200 implements MigrationInterface {
  name = 'RecruitingReliability1740000019200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS platform_job_leases (
        name              text PRIMARY KEY,
        owner             text,
        locked_until      timestamptz NOT NULL DEFAULT '-infinity',
        last_started_at   timestamptz,
        last_finished_at  timestamptz,
        last_status       text,
        last_error        text,
        last_duration_ms  integer,
        last_result       jsonb,
        run_count         bigint NOT NULL DEFAULT 0,
        failure_count     bigint NOT NULL DEFAULT 0,
        CONSTRAINT platform_job_leases_status_check CHECK (last_status IS NULL OR last_status IN ('running','ok','failed'))
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_mail_outbox (
        id                uuid PRIMARY KEY,
        workspace_id      uuid REFERENCES core_workspaces(id),
        communication_id  uuid REFERENCES ats_communications(id) ON DELETE SET NULL,
        application_id    uuid REFERENCES ats_applications(id) ON DELETE SET NULL,
        category          text,
        to_address        text NOT NULL,
        subject           text NOT NULL,
        text_body         text NOT NULL,
        html_body         text,
        ics               jsonb,
        attach_ics        boolean NOT NULL DEFAULT false,
        status            text NOT NULL DEFAULT 'pending',
        attempts          integer NOT NULL DEFAULT 0,
        max_attempts      integer NOT NULL DEFAULT 6,
        next_attempt_at   timestamptz NOT NULL DEFAULT now(),
        locked_until      timestamptz,
        last_error        text,
        sent_at           timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_mail_outbox_status_check CHECK (status IN ('pending','sending','sent','failed','cancelled')),
        CONSTRAINT ats_mail_outbox_attempts_check CHECK (attempts >= 0 AND max_attempts BETWEEN 1 AND 50)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_mail_outbox_due_idx ON ats_mail_outbox (next_attempt_at) WHERE status IN ('pending','sending')`);
    await q(`CREATE INDEX IF NOT EXISTS ats_mail_outbox_application_idx ON ats_mail_outbox (application_id, category) WHERE status = 'pending'`);
    await q(`CREATE INDEX IF NOT EXISTS ats_mail_outbox_workspace_idx ON ats_mail_outbox (workspace_id, created_at DESC)`);
    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON platform_job_leases, ats_mail_outbox TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_mail_outbox`);
    await queryRunner.query(`DROP TABLE IF EXISTS platform_job_leases`);
  }
}
