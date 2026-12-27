import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cove desks: CRM customer references, sales invoice disputes, service known errors,
 * POS till voids, store gift registries, supply lot recalls, manufacturing line clearance,
 * and finance chargebacks.
 */
export class SuiteCove1740000029700 implements MigrationInterface {
  name = 'SuiteCove1740000029700';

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

    await q(table('crm_references', 'account', 'contact'));
    await q(table('sls_disputes', 'invoice', 'reason'));
    await q(table('svc_known_errors', 'ticket', 'workaround'));
    await q(table('pos_voids', 'register', 'receipt'));
    await q(table('store_registries', 'customer', 'event'));
    await q(table('scm_recalls', 'lot', 'reason'));
    await q(table('mfg_clearances', 'line', 'note'));
    await q(table('fin_chargebacks', 'payment', 'reason'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_references, sls_disputes, svc_known_errors, pos_voids,
            store_registries, scm_recalls, mfg_clearances, fin_chargebacks
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_chargebacks`);
    await q(`DROP TABLE IF EXISTS mfg_clearances`);
    await q(`DROP TABLE IF EXISTS scm_recalls`);
    await q(`DROP TABLE IF EXISTS store_registries`);
    await q(`DROP TABLE IF EXISTS pos_voids`);
    await q(`DROP TABLE IF EXISTS svc_known_errors`);
    await q(`DROP TABLE IF EXISTS sls_disputes`);
    await q(`DROP TABLE IF EXISTS crm_references`);
  }
}
