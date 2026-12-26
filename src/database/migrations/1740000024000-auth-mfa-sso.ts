import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sign-in hardening:
 * - `core_user_mfa`: TOTP authenticator per user (encrypted secret, hashed one-time recovery codes).
 * - `core_sso_identities`: links an IdP subject (SAML NameID / OIDC sub) to a user.
 */
export class AuthMfaSso1740000024000 implements MigrationInterface {
  name = 'AuthMfaSso1740000024000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE IF NOT EXISTS core_user_mfa (
        user_id          uuid PRIMARY KEY REFERENCES core_users(id) ON DELETE CASCADE,
        secret_enc       text NOT NULL,
        enabled_at       timestamptz,
        last_used_step   bigint,
        recovery_hashes  text[] NOT NULL DEFAULT '{}',
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )`);

    await q(`
      CREATE TABLE IF NOT EXISTS core_sso_identities (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        user_id          uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        provider         text NOT NULL CHECK (provider IN ('saml', 'oidc')),
        subject          text NOT NULL,
        email            text,
        last_login_at    timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        UNIQUE (organization_id, provider, subject)
      )`);
    await q(`CREATE INDEX IF NOT EXISTS core_sso_identities_user_idx ON core_sso_identities (user_id)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_sso_identities`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_user_mfa`);
  }
}
