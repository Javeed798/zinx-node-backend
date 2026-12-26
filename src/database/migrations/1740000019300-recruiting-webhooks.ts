import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Outbound integration events for recruiting:
 * - `ats_event_outbox`: public domain events written in the same transaction as the change
 *   (transactional outbox), fanned out once to matching endpoints.
 * - `ats_webhooks`: workspace endpoints with an encrypted signing secret, event filter and
 *   health counters (auto-disabled after sustained failure).
 * - `ats_webhook_deliveries`: one row per (endpoint, event), retried with backoff;
 *   the unique key makes fan-out idempotent.
 */
export class RecruitingWebhooks1740000019300 implements MigrationInterface {
  name = 'RecruitingWebhooks1740000019300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_event_outbox (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        type           text NOT NULL,
        payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
        occurred_at    timestamptz NOT NULL DEFAULT now(),
        dispatched_at  timestamptz
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_event_outbox_pending_idx ON ats_event_outbox (occurred_at) WHERE dispatched_at IS NULL`);
    await q(`CREATE INDEX IF NOT EXISTS ats_event_outbox_workspace_idx ON ats_event_outbox (workspace_id, occurred_at DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_webhooks (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        name              text NOT NULL,
        url               text NOT NULL,
        events            text[] NOT NULL DEFAULT '{}',
        secret_ciphertext text NOT NULL,
        secret_hint       text NOT NULL,
        active            boolean NOT NULL DEFAULT true,
        disabled_reason   text,
        failure_streak    integer NOT NULL DEFAULT 0,
        last_success_at   timestamptz,
        last_failure_at   timestamptz,
        created_by        uuid REFERENCES core_users(id) ON DELETE SET NULL,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_webhooks_name_check CHECK (length(name) BETWEEN 1 AND 120),
        CONSTRAINT ats_webhooks_url_check CHECK (length(url) BETWEEN 8 AND 2048)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_webhooks_workspace_idx ON ats_webhooks (workspace_id) WHERE active`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_webhook_deliveries (
        id               uuid PRIMARY KEY,
        webhook_id       uuid NOT NULL REFERENCES ats_webhooks(id) ON DELETE CASCADE,
        event_id         uuid NOT NULL REFERENCES ats_event_outbox(id) ON DELETE CASCADE,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        event_type       text NOT NULL,
        status           text NOT NULL DEFAULT 'pending',
        attempts         integer NOT NULL DEFAULT 0,
        max_attempts     integer NOT NULL DEFAULT 8,
        next_attempt_at  timestamptz NOT NULL DEFAULT now(),
        locked_until     timestamptz,
        response_status  integer,
        response_ms      integer,
        response_body    text,
        last_error       text,
        delivered_at     timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_webhook_deliveries_status_check CHECK (status IN ('pending','sending','delivered','failed','cancelled')),
        CONSTRAINT ats_webhook_deliveries_unique UNIQUE (webhook_id, event_id)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_webhook_deliveries_due_idx ON ats_webhook_deliveries (next_attempt_at) WHERE status IN ('pending','sending')`);
    await q(`CREATE INDEX IF NOT EXISTS ats_webhook_deliveries_webhook_idx ON ats_webhook_deliveries (webhook_id, created_at DESC)`);
    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ats_event_outbox, ats_webhooks, ats_webhook_deliveries TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ats_webhook_deliveries`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_webhooks`);
    await queryRunner.query(`DROP TABLE IF EXISTS ats_event_outbox`);
  }
}
