import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Dune desks: CRM case studies, sales proof of delivery, service incidents,
 * POS till exchanges, store credit, supply inbound QC, manufacturing andon,
 * and finance refunds.
 */
export class SuiteDune1740000029800 implements MigrationInterface {
  name = 'SuiteDune1740000029800';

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

    await q(table('crm_case_studies', 'account', 'title'));
    await q(table('sls_pods', 'delivery', 'signer'));
    await q(table('svc_incidents', 'ticket', 'impact'));
    await q(table('pos_exchanges', 'register', 'receipt'));
    await q(table('store_credits', 'customer', 'amount'));
    await q(table('scm_inbound_qc', 'receipt', 'finding'));
    await q(table('mfg_andons', 'line', 'reason'));
    await q(table('fin_refunds', 'payment', 'amount'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_case_studies, sls_pods, svc_incidents, pos_exchanges,
            store_credits, scm_inbound_qc, mfg_andons, fin_refunds
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_refunds`);
    await q(`DROP TABLE IF EXISTS mfg_andons`);
    await q(`DROP TABLE IF EXISTS scm_inbound_qc`);
    await q(`DROP TABLE IF EXISTS store_credits`);
    await q(`DROP TABLE IF EXISTS pos_exchanges`);
    await q(`DROP TABLE IF EXISTS svc_incidents`);
    await q(`DROP TABLE IF EXISTS sls_pods`);
    await q(`DROP TABLE IF EXISTS crm_case_studies`);
  }
}
