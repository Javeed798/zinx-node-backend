import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Mesa desks: sales contract renewals, service customer assets, supply
 * transportation, store recommendations, POS gift receipts, finance
 * profitability, work dependencies, and insights emissions.
 */
export class SuiteMesa1740000030400 implements MigrationInterface {
  name = 'SuiteMesa1740000030400';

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

    await q(table('sls_renewals', 'account', 'term'));
    await q(table('svc_customer_assets', 'customer', 'asset'));
    await q(table('scm_transport', 'shipment', 'carrier'));
    await q(table('store_recommendations', 'product', 'related'));
    await q(table('pos_gift_receipts', 'register', 'receipt'));
    await q(table('fin_profitability', 'segment', 'margin'));
    await q(table('wrk_dependencies', 'task', 'depends'));
    await q(table('ins_emissions', 'source', 'amount'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sls_renewals, svc_customer_assets, scm_transport, store_recommendations,
            pos_gift_receipts, fin_profitability, wrk_dependencies, ins_emissions
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_emissions`);
    await q(`DROP TABLE IF EXISTS wrk_dependencies`);
    await q(`DROP TABLE IF EXISTS fin_profitability`);
    await q(`DROP TABLE IF EXISTS pos_gift_receipts`);
    await q(`DROP TABLE IF EXISTS store_recommendations`);
    await q(`DROP TABLE IF EXISTS scm_transport`);
    await q(`DROP TABLE IF EXISTS svc_customer_assets`);
    await q(`DROP TABLE IF EXISTS sls_renewals`);
  }
}
