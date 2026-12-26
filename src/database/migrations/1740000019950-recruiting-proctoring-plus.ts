import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Proctoring, second wave.
 *  - `ats_assessment_invites.activity`: per-question time on task and typing aggregates, merged
 *    from candidate heartbeats (counts and sums only, never keystrokes or content).
 *  - `ats_attempt_sessions`: each browser tab that worked on an attempt, with a hashed client
 *    address and a coarse network prefix, so a second tab, a network change or a device change is visible.
 *  - `ats_proctor_actions`: what staff did to a live attempt (warn, extend, end, identity verdict).
 *    Warnings are delivered to the candidate on their next heartbeat.
 *  - `ats_code_fingerprints`: winnowed token fingerprints of submitted code, for similarity checks.
 *  - Snapshots gain a `kind` (camera / screen / id_document) and new reasons.
 */
export class RecruitingProctoringPlus1740000019950 implements MigrationInterface {
  name = 'RecruitingProctoringPlus1740000019950';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE ats_assessment_invites ADD COLUMN IF NOT EXISTS activity jsonb NOT NULL DEFAULT '{}'::jsonb`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_attempt_sessions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        invite_id     uuid NOT NULL REFERENCES ats_assessment_invites(id) ON DELETE CASCADE,
        session_key   text NOT NULL,
        ip_hash       text,
        ip_prefix     text,
        user_agent    text,
        environment   jsonb NOT NULL DEFAULT '{}'::jsonb,
        heartbeats    integer NOT NULL DEFAULT 0,
        started_at    timestamptz NOT NULL DEFAULT now(),
        last_seen_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_attempt_sessions_key_uniq UNIQUE (invite_id, session_key),
        CONSTRAINT ats_attempt_sessions_key_len CHECK (char_length(session_key) BETWEEN 16 AND 64)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_attempt_sessions_invite_idx ON ats_attempt_sessions (invite_id, last_seen_at DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_proctor_actions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        invite_id     uuid NOT NULL REFERENCES ats_assessment_invites(id) ON DELETE CASCADE,
        kind          text NOT NULL,
        message       text,
        minutes       integer,
        verdict       text,
        actor_id      uuid,
        actor_name    text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        delivered_at  timestamptz,
        CONSTRAINT ats_proctor_actions_kind_check CHECK (kind IN ('warn','extend','terminate','identity')),
        CONSTRAINT ats_proctor_actions_verdict_check CHECK (verdict IS NULL OR verdict IN ('verified','mismatch','unclear')),
        CONSTRAINT ats_proctor_actions_message_len CHECK (message IS NULL OR char_length(message) <= 500)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_proctor_actions_invite_idx ON ats_proctor_actions (invite_id, created_at)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_proctor_actions_pending_idx ON ats_proctor_actions (invite_id) WHERE kind = 'warn' AND delivered_at IS NULL`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_code_fingerprints (
        invite_id     uuid NOT NULL REFERENCES ats_assessment_invites(id) ON DELETE CASCADE,
        question_id   uuid NOT NULL,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        language      text NOT NULL,
        fingerprints  integer[] NOT NULL,
        token_count   integer NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (invite_id, question_id)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_code_fingerprints_question_idx ON ats_code_fingerprints (workspace_id, question_id, created_at DESC)`);

    await q(`ALTER TABLE ats_proctor_snapshots ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'camera'`);
    await q(`ALTER TABLE ats_proctor_snapshots DROP CONSTRAINT IF EXISTS ats_proctor_snapshots_kind_check`);
    await q(`ALTER TABLE ats_proctor_snapshots ADD CONSTRAINT ats_proctor_snapshots_kind_check CHECK (kind IN ('camera','screen','id_document'))`);
    await q(`ALTER TABLE ats_proctor_snapshots DROP CONSTRAINT IF EXISTS ats_proctor_snapshots_reason_check`);
    await q(`
      ALTER TABLE ats_proctor_snapshots ADD CONSTRAINT ats_proctor_snapshots_reason_check
        CHECK (reason IN ('interval','no_face','multiple_faces','looking_away','consent','object','identity','face_mismatch'))
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ats_attempt_sessions, ats_proctor_actions, ats_code_fingerprints TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DELETE FROM ats_proctor_snapshots WHERE kind <> 'camera' OR reason NOT IN ('interval','no_face','multiple_faces','looking_away','consent')`);
    await q(`ALTER TABLE ats_proctor_snapshots DROP CONSTRAINT IF EXISTS ats_proctor_snapshots_reason_check`);
    await q(`ALTER TABLE ats_proctor_snapshots ADD CONSTRAINT ats_proctor_snapshots_reason_check CHECK (reason IN ('interval','no_face','multiple_faces','looking_away','consent'))`);
    await q(`ALTER TABLE ats_proctor_snapshots DROP CONSTRAINT IF EXISTS ats_proctor_snapshots_kind_check`);
    await q(`ALTER TABLE ats_proctor_snapshots DROP COLUMN IF EXISTS kind`);
    await q(`DROP TABLE IF EXISTS ats_code_fingerprints`);
    await q(`DROP TABLE IF EXISTS ats_proctor_actions`);
    await q(`DROP TABLE IF EXISTS ats_attempt_sessions`);
    await q(`ALTER TABLE ats_assessment_invites DROP COLUMN IF EXISTS activity`);
  }
}
