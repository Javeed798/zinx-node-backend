import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Shoal desks: IoT, embedded BI, care plans, van stock, partner fulfillment,
 * marketplace listings, privileged access, phishing simulation, and backups.
 */
export class SuiteShoal1740000030800 implements MigrationInterface {
  name = 'SuiteShoal1740000030800';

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

    await q(table('mfg_iot', 'asset', 'reading'));
    await q(table('ins_embedded', 'board', 'source'));
    await q(table('crm_care_plans', 'patient', 'plan'));
    await q(table('scm_van_stock', 'van', 'item'));
    await q(table('scm_partner_fulfillment', 'partner', 'order_ref'));
    await q(table('shp_marketplace', 'channel', 'listing'));
    await q(table('peo_privileged_access', 'person', 'privilege'));
    await q(table('peo_phishing', 'campaign', 'audience'));
    await q(table('wrk_backups', 'dataset', 'target'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            mfg_iot, ins_embedded, crm_care_plans, scm_van_stock,
            scm_partner_fulfillment, shp_marketplace, peo_privileged_access,
            peo_phishing, wrk_backups
          TO zinx_app;
        END IF;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q('DROP TABLE IF EXISTS wrk_backups');
    await q('DROP TABLE IF EXISTS peo_phishing');
    await q('DROP TABLE IF EXISTS peo_privileged_access');
    await q('DROP TABLE IF EXISTS shp_marketplace');
    await q('DROP TABLE IF EXISTS scm_partner_fulfillment');
    await q('DROP TABLE IF EXISTS scm_van_stock');
    await q('DROP TABLE IF EXISTS crm_care_plans');
    await q('DROP TABLE IF EXISTS ins_embedded');
    await q('DROP TABLE IF EXISTS mfg_iot');
  }
}
