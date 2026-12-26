import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Candidate privacy (GDPR / DPDP data-subject rights) for recruiting:
 * - `ats_privacy_requests`: erasure requests per workspace (the employer is the controller),
 *   with a response deadline; unanswered requests are fulfilled automatically when due.
 * - `ats_storage_purge`: deferred, reference-checked deletion of stored files, written in the
 *   same transaction as the erasure so a rolled-back erasure never deletes files.
 * - Workspace retention policy (`candidate_retention_months`) and `ats_candidates.erased_at`.
 */
export class RecruitingPrivacy1740000019400 implements MigrationInterface {
  name = 'RecruitingPrivacy1740000019400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_privacy_requests (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        account_id      uuid REFERENCES ats_candidate_accounts(id) ON DELETE SET NULL,
        kind            text NOT NULL DEFAULT 'erasure',
        source          text NOT NULL,
        status          text NOT NULL DEFAULT 'pending',
        reason          text,
        decline_reason  text,
        due_at          timestamptz NOT NULL,
        requested_at    timestamptz NOT NULL DEFAULT now(),
        resolved_at     timestamptz,
        resolved_by     uuid REFERENCES core_users(id) ON DELETE SET NULL,
        CONSTRAINT ats_privacy_requests_kind_check CHECK (kind IN ('erasure')),
        CONSTRAINT ats_privacy_requests_source_check CHECK (source IN ('candidate','staff','retention')),
        CONSTRAINT ats_privacy_requests_status_check CHECK (status IN ('pending','completed','declined','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_privacy_requests_open_uidx ON ats_privacy_requests (workspace_id, candidate_id, kind) WHERE status = 'pending'`);
    await q(`CREATE INDEX IF NOT EXISTS ats_privacy_requests_due_idx ON ats_privacy_requests (due_at) WHERE status = 'pending'`);
    await q(`CREATE INDEX IF NOT EXISTS ats_privacy_requests_workspace_idx ON ats_privacy_requests (workspace_id, requested_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_privacy_requests_account_idx ON ats_privacy_requests (account_id) WHERE account_id IS NOT NULL`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_storage_purge (
        storage_key      text PRIMARY KEY,
        reason           text NOT NULL,
        enqueued_at      timestamptz NOT NULL DEFAULT now(),
        next_attempt_at  timestamptz NOT NULL DEFAULT now(),
        attempts         integer NOT NULL DEFAULT 0,
        last_error       text
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_storage_purge_due_idx ON ats_storage_purge (next_attempt_at)`);

    await q(`ALTER TABLE ats_workspace_settings ADD COLUMN IF NOT EXISTS candidate_retention_months integer`);
    await q(`ALTER TABLE ats_workspace_settings ADD COLUMN IF NOT EXISTS privacy_request_days integer NOT NULL DEFAULT 30`);
    await q(`
      DO $$ BEGIN
        ALTER TABLE ats_workspace_settings ADD CONSTRAINT ats_workspace_settings_retention_check
          CHECK ((candidate_retention_months IS NULL OR candidate_retention_months BETWEEN 3 AND 120) AND privacy_request_days BETWEEN 1 AND 90);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$
    `);
    await q(`ALTER TABLE ats_candidates ADD COLUMN IF NOT EXISTS erased_at timestamptz`);
    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ats_privacy_requests, ats_storage_purge TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ats_candidates DROP COLUMN IF EXISTS erased_at`);
    await queryRunner.query(`ALTER TABLE ats_workspace_settings DROP CONSTRAINT IF EXISTS ats_workspace_settings_retention_check`);
    await queryRunner.query(`ALTER TABLE ats_workspace_settings DROP COLUMN IF EXISTS privacy_request_days`);
    await queryRunner.query(`ALTER TABLE ats_workspace_settings DROP COLUMN IF EXISTS candidate_retention_months`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_storage_purge`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_privacy_requests`);
  }
}
