import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Customer portal for Service: a public help center of published KB articles, plus
 * ticket submit/track links so customers can follow a case without a staff login.
 */
export class CustomerPortal1740000024500 implements MigrationInterface {
  name = 'CustomerPortal1740000024500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE svc_portal_settings (
        workspace_id       uuid PRIMARY KEY REFERENCES core_workspaces(id) ON DELETE CASCADE,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        enabled            boolean NOT NULL DEFAULT false,
        headline           text NOT NULL DEFAULT 'How can we help?',
        intro              text,
        allow_tickets      boolean NOT NULL DEFAULT true,
        updated_by         uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE svc_portal_tokens (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        ticket_id       uuid NOT NULL REFERENCES svc_tickets(id) ON DELETE CASCADE,
        token_hash      text NOT NULL,
        email           text NOT NULL,
        expires_at      timestamptz NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_portal_tokens_hash_idx ON svc_portal_tokens (token_hash)`);
    await q(`CREATE INDEX svc_portal_tokens_ticket_idx ON svc_portal_tokens (ticket_id)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON svc_portal_settings, svc_portal_tokens TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS svc_portal_tokens`);
    await q(`DROP TABLE IF EXISTS svc_portal_settings`);
  }
}
