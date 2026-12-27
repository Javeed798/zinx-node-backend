import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Vale desks: CRM buying committee, sales proformas, service problem records,
 * POS cash drops, store gift wraps, supply consignments, manufacturing changeovers,
 * and finance write-offs.
 */
export class SuiteVale1740000029500 implements MigrationInterface {
  name = 'SuiteVale1740000029500';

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

    await q(table('crm_committee', 'account', 'member'));
    await q(table('sls_proformas', 'customer', 'amount'));
    await q(table('svc_problems', 'ticket', 'cause'));
    await q(table('pos_drops', 'register', 'amount'));
    await q(table('store_wraps', 'document', 'wrap'));
    await q(table('scm_consignments', 'vendor', 'item'));
    await q(table('mfg_changeovers', 'line', 'note'));
    await q(table('fin_writeoffs', 'invoice', 'reason'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_committee, sls_proformas, svc_problems, pos_drops,
            store_wraps, scm_consignments, mfg_changeovers, fin_writeoffs
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_writeoffs`);
    await q(`DROP TABLE IF EXISTS mfg_changeovers`);
    await q(`DROP TABLE IF EXISTS scm_consignments`);
    await q(`DROP TABLE IF EXISTS store_wraps`);
    await q(`DROP TABLE IF EXISTS pos_drops`);
    await q(`DROP TABLE IF EXISTS svc_problems`);
    await q(`DROP TABLE IF EXISTS sls_proformas`);
    await q(`DROP TABLE IF EXISTS crm_committee`);
  }
}
