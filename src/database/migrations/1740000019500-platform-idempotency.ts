import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `platform_idempotency_keys`: request de-duplication for unsafe HTTP calls that carry an
 * `Idempotency-Key` header. A key is claimed with a lease while the request runs, then
 * stores the response so a retry replays it instead of repeating the side effect.
 */
export class PlatformIdempotency1740000019500 implements MigrationInterface {
  name = 'PlatformIdempotency1740000019500';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS platform_idempotency_keys (
        scope            text NOT NULL,
        key              text NOT NULL,
        fingerprint      text NOT NULL,
        status           text NOT NULL DEFAULT 'in_progress',
        claim_token      uuid NOT NULL,
        response_status  integer,
        response_body    jsonb,
        locked_until     timestamptz NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        expires_at       timestamptz NOT NULL,
        PRIMARY KEY (scope, key),
        CONSTRAINT platform_idem_status_check CHECK (status IN ('in_progress','completed'))
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS platform_idem_expires_idx ON platform_idempotency_keys (expires_at)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS platform_idempotency_keys`);
  }
}
