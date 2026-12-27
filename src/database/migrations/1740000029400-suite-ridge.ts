import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ridge desks: CRM customer visits, sales packing slips, service spare parts,
 * POS till audits, store preorders, supply dock slots, work standups,
 * and insights KPI targets.
 */
export class SuiteRidge1740000029400 implements MigrationInterface {
  name = 'SuiteRidge1740000029400';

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

    await q(table('crm_visits', 'account', 'purpose'));
    await q(table('sls_packing', 'document', 'customer'));
    await q(table('svc_parts', 'ticket', 'part'));
    await q(table('pos_audits', 'register', 'note'));
    await q(table('store_preorders', 'customer', 'item'));
    await q(table('scm_docks', 'dock', 'arrival_window'));
    await q(table('wrk_standups', 'team', 'note'));
    await q(table('ins_targets', 'metric', 'target'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_visits, sls_packing, svc_parts, pos_audits,
            store_preorders, scm_docks, wrk_standups, ins_targets
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_targets`);
    await q(`DROP TABLE IF EXISTS wrk_standups`);
    await q(`DROP TABLE IF EXISTS scm_docks`);
    await q(`DROP TABLE IF EXISTS store_preorders`);
    await q(`DROP TABLE IF EXISTS pos_audits`);
    await q(`DROP TABLE IF EXISTS svc_parts`);
    await q(`DROP TABLE IF EXISTS sls_packing`);
    await q(`DROP TABLE IF EXISTS crm_visits`);
  }
}
