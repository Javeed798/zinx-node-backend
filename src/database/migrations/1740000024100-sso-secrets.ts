import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Write-only SSO credentials (OIDC client secret), kept out of the readable settings profile. */
export class SsoSecrets1740000024100 implements MigrationInterface {
  name = 'SsoSecrets1740000024100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS core_sso_secrets (
        organization_id         uuid PRIMARY KEY REFERENCES core_organizations(id) ON DELETE CASCADE,
        oidc_client_secret_enc  text,
        updated_by              uuid REFERENCES core_users(id) ON DELETE SET NULL,
        updated_at              timestamptz NOT NULL DEFAULT now()
      )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_sso_secrets`);
  }
}
