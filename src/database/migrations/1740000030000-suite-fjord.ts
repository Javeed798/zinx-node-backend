import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Fjord desks: CRM demo requests, sales delivery exceptions, service SLA breaches,
 * POS rain checks, store size guides, people shift premiums, work blockers,
 * and insights watchlists.
 */
export class SuiteFjord1740000030000 implements MigrationInterface {
  name = 'SuiteFjord1740000030000';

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

    await q(table('crm_demos', 'account', 'topic'));
    await q(table('sls_exceptions', 'delivery', 'reason'));
    await q(table('svc_breaches', 'ticket', 'sla'));
    await q(table('pos_rainchecks', 'register', 'item'));
    await q(table('store_guides', 'product', 'chart'));
    await q(table('peo_premiums', 'employee', 'amount'));
    await q(table('wrk_blockers', 'item', 'blocker'));
    await q(table('ins_watchlists', 'name', 'metric'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_demos, sls_exceptions, svc_breaches, pos_rainchecks,
            store_guides, peo_premiums, wrk_blockers, ins_watchlists
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_watchlists`);
    await q(`DROP TABLE IF EXISTS wrk_blockers`);
    await q(`DROP TABLE IF EXISTS peo_premiums`);
    await q(`DROP TABLE IF EXISTS store_guides`);
    await q(`DROP TABLE IF EXISTS pos_rainchecks`);
    await q(`DROP TABLE IF EXISTS svc_breaches`);
    await q(`DROP TABLE IF EXISTS sls_exceptions`);
    await q(`DROP TABLE IF EXISTS crm_demos`);
  }
}
