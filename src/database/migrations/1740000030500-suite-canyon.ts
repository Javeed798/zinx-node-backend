import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Canyon desks: domain registrations, chemical formulas, multi-channel
 * messages, networking connections, secure coding, academic courses,
 * business formation, and mail archive.
 */
export class SuiteCanyon1740000030500 implements MigrationInterface {
  name = 'SuiteCanyon1740000030500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const table = (name: string, first: string, second: string) => `
      CREATE TABLE ${name} (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        ${first} text NOT NULL,
        ${second} text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `;

    await q(table('crm_domain_registrations', 'domain', 'registrar'));
    await q(table('wrk_formulas', 'compound', 'structure'));
    await q(table('wrk_messaging', 'channel', 'recipient'));
    await q(table('crm_connections', 'contact', 'company'));
    await q(table('peo_secure_coding', 'course', 'audience'));
    await q(table('peo_academic', 'course', 'cohort'));
    await q(table('fin_formation', 'entity_name', 'jurisdiction'));
    await q(table('wrk_mail_archive', 'mailbox', 'retention'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_domain_registrations, wrk_formulas, wrk_messaging, crm_connections,
            peo_secure_coding, peo_academic, fin_formation, wrk_mail_archive
          TO zinx_app;
        END IF;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q('DROP TABLE IF EXISTS wrk_mail_archive');
    await q('DROP TABLE IF EXISTS fin_formation');
    await q('DROP TABLE IF EXISTS peo_academic');
    await q('DROP TABLE IF EXISTS peo_secure_coding');
    await q('DROP TABLE IF EXISTS crm_connections');
    await q('DROP TABLE IF EXISTS wrk_messaging');
    await q('DROP TABLE IF EXISTS wrk_formulas');
    await q('DROP TABLE IF EXISTS crm_domain_registrations');
  }
}
