import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Glacier desks: CRM mutual action plans, sales pick exceptions, service
 * maintenance windows, POS paid outs, store care guides, supply expiry alerts,
 * manufacturing batch records, and finance bank transfers.
 */
export class SuiteGlacier1740000030100 implements MigrationInterface {
  name = 'SuiteGlacier1740000030100';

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

    await q(table('crm_action_plans', 'account', 'plan'));
    await q(table('sls_pick_exceptions', 'order_ref', 'shortage'));
    await q(table('svc_windows', 'asset', 'slot'));
    await q(table('pos_payouts', 'register', 'amount'));
    await q(table('store_care', 'product', 'care'));
    await q(table('scm_expiry', 'lot', 'expiry'));
    await q(table('mfg_batches', 'job', 'batch'));
    await q(table('fin_bank_transfers', 'account', 'amount'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_action_plans, sls_pick_exceptions, svc_windows, pos_payouts,
            store_care, scm_expiry, mfg_batches, fin_bank_transfers
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_bank_transfers`);
    await q(`DROP TABLE IF EXISTS mfg_batches`);
    await q(`DROP TABLE IF EXISTS scm_expiry`);
    await q(`DROP TABLE IF EXISTS store_care`);
    await q(`DROP TABLE IF EXISTS pos_payouts`);
    await q(`DROP TABLE IF EXISTS svc_windows`);
    await q(`DROP TABLE IF EXISTS sls_pick_exceptions`);
    await q(`DROP TABLE IF EXISTS crm_action_plans`);
  }
}
