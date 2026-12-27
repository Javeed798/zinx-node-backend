import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 4: authenticated customer portal — invited logins, sessions, and
 * account access to orders, invoices, payments, statements and cases.
 */
export class CustomerAccountPortal1740000027200 implements MigrationInterface {
  name = 'CustomerAccountPortal1740000027200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE sls_portal_users (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        company_id          uuid NOT NULL REFERENCES crm_companies(id),
        email               text NOT NULL,
        name                text NOT NULL,
        password_hash       text,
        status              text NOT NULL DEFAULT 'invited',
        invite_token_hash   text,
        invite_expires_at   timestamptz,
        last_login_at       timestamptz,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_portal_users_status_check CHECK (status IN ('invited','active','disabled')),
        UNIQUE (workspace_id, email)
      )
    `);
    await q(`CREATE INDEX sls_portal_users_company_idx ON sls_portal_users (workspace_id, company_id)`);
    await q(`CREATE UNIQUE INDEX sls_portal_users_invite_idx ON sls_portal_users (invite_token_hash) WHERE invite_token_hash IS NOT NULL`);

    await q(`
      CREATE TABLE sls_portal_sessions (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        user_id             uuid NOT NULL REFERENCES sls_portal_users(id) ON DELETE CASCADE,
        token_hash          text NOT NULL,
        expires_at          timestamptz NOT NULL,
        created_at          timestamptz NOT NULL DEFAULT now(),
        revoked_at          timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_portal_sessions_hash_idx ON sls_portal_sessions (token_hash)`);
    await q(`CREATE INDEX sls_portal_sessions_user_idx ON sls_portal_sessions (user_id, expires_at)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON sls_portal_users, sls_portal_sessions TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS sls_portal_sessions`);
    await q(`DROP TABLE IF EXISTS sls_portal_users`);
  }
}
