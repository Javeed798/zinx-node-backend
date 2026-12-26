import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Candidate messaging beyond email.
 * - `ats_candidate_phones`: the one number a candidate verified for text messages, with their
 *   consent record (opt-in time and consent text version, opt-out time and source). Separate
 *   from the free-text profile phone: this row is a consent record, not profile data.
 * - `ats_text_outbox`: transactional outbox for SMS (and future messaging channels), same
 *   delivery guarantees as `ats_mail_outbox`, plus provider delivery receipts.
 * - `ats_workspace_settings.sms_enabled`: texting candidates costs money and is opt-in per
 *   workspace.
 * - `ats_mail_outbox.from_name` / `reply_to`: the workspace's sender identity, captured at
 *   enqueue time like the rest of the message.
 */
export class RecruitingMessaging1740000019910 implements MigrationInterface {
  name = 'RecruitingMessaging1740000019910';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_candidate_phones (
        account_id         uuid PRIMARY KEY REFERENCES ats_candidate_accounts(id) ON DELETE CASCADE,
        phone_e164         text NOT NULL,
        verified_at        timestamptz,
        sms_opt_in         boolean NOT NULL DEFAULT false,
        consent_version    text,
        opted_in_at        timestamptz,
        opted_out_at       timestamptz,
        opt_out_source     text,
        code_hash          text,
        code_expires_at    timestamptz,
        code_attempts      integer NOT NULL DEFAULT 0,
        codes_sent         integer NOT NULL DEFAULT 0,
        codes_window_start timestamptz,
        last_code_sent_at  timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_candidate_phones_e164_check CHECK (phone_e164 ~ '^\\+[1-9][0-9]{6,14}$'),
        CONSTRAINT ats_candidate_phones_opt_out_source_check CHECK (opt_out_source IS NULL OR opt_out_source IN ('candidate','keyword','provider')),
        CONSTRAINT ats_candidate_phones_opt_in_check CHECK (NOT sms_opt_in OR verified_at IS NOT NULL)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_candidate_phones_number_idx ON ats_candidate_phones (phone_e164)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_text_outbox (
        id                   uuid PRIMARY KEY,
        channel              text NOT NULL DEFAULT 'sms',
        workspace_id         uuid REFERENCES core_workspaces(id),
        account_id           uuid REFERENCES ats_candidate_accounts(id) ON DELETE SET NULL,
        communication_id     uuid REFERENCES ats_communications(id) ON DELETE SET NULL,
        application_id       uuid REFERENCES ats_applications(id) ON DELETE SET NULL,
        category             text NOT NULL,
        to_address           text NOT NULL,
        body                 text NOT NULL,
        status               text NOT NULL DEFAULT 'pending',
        attempts             integer NOT NULL DEFAULT 0,
        max_attempts         integer NOT NULL DEFAULT 5,
        next_attempt_at      timestamptz NOT NULL DEFAULT now(),
        locked_until         timestamptz,
        provider_message_id  text,
        last_error           text,
        sent_at              timestamptz,
        delivered_at         timestamptz,
        created_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_text_outbox_channel_check CHECK (channel IN ('sms')),
        CONSTRAINT ats_text_outbox_status_check CHECK (status IN ('pending','sending','sent','delivered','undelivered','failed','cancelled'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_text_outbox_due_idx ON ats_text_outbox (next_attempt_at) WHERE status IN ('pending','sending')`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_text_outbox_provider_uidx ON ats_text_outbox (provider_message_id) WHERE provider_message_id IS NOT NULL`);
    await q(`CREATE INDEX IF NOT EXISTS ats_text_outbox_application_idx ON ats_text_outbox (application_id) WHERE application_id IS NOT NULL`);
    await q(`CREATE INDEX IF NOT EXISTS ats_text_outbox_account_idx ON ats_text_outbox (account_id) WHERE account_id IS NOT NULL`);
    await q(`ALTER TABLE ats_workspace_settings ADD COLUMN IF NOT EXISTS sms_enabled boolean NOT NULL DEFAULT false`);
    await q(`ALTER TABLE ats_mail_outbox ADD COLUMN IF NOT EXISTS from_name text`);
    await q(`ALTER TABLE ats_mail_outbox ADD COLUMN IF NOT EXISTS reply_to text`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ats_mail_outbox DROP COLUMN IF EXISTS reply_to`);
    await queryRunner.query(`ALTER TABLE ats_mail_outbox DROP COLUMN IF EXISTS from_name`);
    await queryRunner.query(`ALTER TABLE ats_workspace_settings DROP COLUMN IF EXISTS sms_enabled`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_text_outbox`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_candidate_phones`);
  }
}
