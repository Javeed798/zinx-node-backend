import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marsh desks: CRM quarterly business reviews, sales loading slips, service
 * spare requests, POS cash counts, store lookbooks, people uniforms, work
 * parking lots, and insights annotations.
 */
export class SuiteMarsh1740000030200 implements MigrationInterface {
  name = 'SuiteMarsh1740000030200';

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

    await q(table('crm_qbrs', 'account', 'notes'));
    await q(table('sls_loading', 'order_ref', 'dock'));
    await q(table('svc_spare_requests', 'part', 'qty'));
    await q(table('pos_cash_counts', 'register', 'counted'));
    await q(table('store_lookbooks', 'name', 'collection'));
    await q(table('peo_uniforms', 'employee', 'size'));
    await q(table('wrk_parking', 'item', 'note'));
    await q(table('ins_annotations', 'report', 'note'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_qbrs, sls_loading, svc_spare_requests, pos_cash_counts,
            store_lookbooks, peo_uniforms, wrk_parking, ins_annotations
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_annotations`);
    await q(`DROP TABLE IF EXISTS wrk_parking`);
    await q(`DROP TABLE IF EXISTS peo_uniforms`);
    await q(`DROP TABLE IF EXISTS store_lookbooks`);
    await q(`DROP TABLE IF EXISTS pos_cash_counts`);
    await q(`DROP TABLE IF EXISTS svc_spare_requests`);
    await q(`DROP TABLE IF EXISTS sls_loading`);
    await q(`DROP TABLE IF EXISTS crm_qbrs`);
  }
}
