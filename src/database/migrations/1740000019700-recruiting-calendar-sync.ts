import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * External calendar sync (Google Calendar, Microsoft 365) for interviewers.
 * - `ats_calendar_connections`: one OAuth connection per user, workspace and provider; tokens
 *   are sealed with `SecretBox`. Sync health (failures, backoff, re-auth) lives on the row.
 * - `ats_calendar_oauth_states`: single-use, short-lived OAuth `state` (stored hashed) with
 *   the sealed PKCE verifier, so a callback cannot be replayed or forged.
 * - `ats_calendar_events`: interview → remote event mapping plus a fingerprint of what was
 *   last written, so the reconciler only calls the provider when something changed.
 * - `ats_busy_blocks.connection_id`: busy time imported from a connection; replaced per sync.
 */
export class RecruitingCalendarSync1740000019700 implements MigrationInterface {
  name = 'RecruitingCalendarSync1740000019700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_calendar_connections (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        user_id              uuid NOT NULL REFERENCES core_users(id),
        provider             text NOT NULL CONSTRAINT ats_calendar_provider_check CHECK (provider IN ('google', 'microsoft')),
        account_email        text,
        access_token         text NOT NULL,
        refresh_token        text,
        token_expires_at     timestamptz NOT NULL,
        scopes               text[] NOT NULL DEFAULT '{}',
        status               text NOT NULL DEFAULT 'active' CONSTRAINT ats_calendar_status_check CHECK (status IN ('active', 'reauth_required')),
        sync_busy            boolean NOT NULL DEFAULT true,
        push_events          boolean NOT NULL DEFAULT true,
        busy_synced_at       timestamptz,
        events_synced_at     timestamptz,
        next_sync_at         timestamptz NOT NULL DEFAULT now(),
        consecutive_failures integer NOT NULL DEFAULT 0,
        last_error           text,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_calendar_connections_unique UNIQUE (workspace_id, user_id, provider)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_calendar_connections_due_idx ON ats_calendar_connections (next_sync_at) WHERE status = 'active'`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_calendar_oauth_states (
        state_hash     text PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        user_id        uuid NOT NULL REFERENCES core_users(id),
        provider       text NOT NULL,
        code_verifier  text NOT NULL,
        return_to      text,
        expires_at     timestamptz NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_calendar_events (
        connection_id      uuid NOT NULL REFERENCES ats_calendar_connections(id) ON DELETE CASCADE,
        interview_id       uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        external_event_id  text NOT NULL,
        fingerprint        text NOT NULL,
        starts_at          timestamptz NOT NULL,
        ends_at            timestamptz NOT NULL,
        synced_at          timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (connection_id, interview_id)
      )
    `);

    await q(`ALTER TABLE ats_busy_blocks ADD COLUMN IF NOT EXISTS connection_id uuid REFERENCES ats_calendar_connections(id) ON DELETE CASCADE`);
    await q(`CREATE INDEX IF NOT EXISTS ats_busy_blocks_connection_idx ON ats_busy_blocks (connection_id) WHERE connection_id IS NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM ats_busy_blocks WHERE connection_id IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE ats_busy_blocks DROP COLUMN IF EXISTS connection_id`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_calendar_events`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_calendar_oauth_states`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_calendar_connections`);
  }
}
