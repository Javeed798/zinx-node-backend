import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Delta desks: CRM win-backs, sales customer pickups, service after-hours
 * notes, POS float requests, store waitlists, supply putaway exceptions,
 * manufacturing tool calibration, and finance vendor advances.
 */
export class SuiteDelta1740000030300 implements MigrationInterface {
  name = 'SuiteDelta1740000030300';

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

    await q(table('crm_win_backs', 'account', 'offer'));
    await q(table('sls_pickups', 'order_ref', 'slot'));
    await q(table('svc_after_hours', 'ticket', 'note'));
    await q(table('pos_floats', 'register', 'amount'));
    await q(table('store_waitlists', 'product', 'customer'));
    await q(table('scm_putaway_exceptions', 'bin', 'issue'));
    await q(table('mfg_calibration', 'tool', 'due'));
    await q(table('fin_advances', 'vendor', 'amount'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_win_backs, sls_pickups, svc_after_hours, pos_floats,
            store_waitlists, scm_putaway_exceptions, mfg_calibration, fin_advances
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_advances`);
    await q(`DROP TABLE IF EXISTS mfg_calibration`);
    await q(`DROP TABLE IF EXISTS scm_putaway_exceptions`);
    await q(`DROP TABLE IF EXISTS store_waitlists`);
    await q(`DROP TABLE IF EXISTS pos_floats`);
    await q(`DROP TABLE IF EXISTS svc_after_hours`);
    await q(`DROP TABLE IF EXISTS sls_pickups`);
    await q(`DROP TABLE IF EXISTS crm_win_backs`);
  }
}
