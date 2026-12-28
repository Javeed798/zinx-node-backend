import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cay desks: duplicate merge, account hierarchy, field history, wealth advising,
 * case swarming, tax provision, electronic payments, merchandising, customer voice,
 * identity access, master planning, and partner commissions.
 */
export class SuiteCay1740000031400 implements MigrationInterface {
  name = 'SuiteCay1740000031400';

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

    await q(table('crm_duplicates', 'match_key', 'record_name'));
    await q(table('crm_account_hierarchy', 'parent', 'child'));
    await q(table('crm_field_history', 'record_ref', 'field_name'));
    await q(table('crm_wealth', 'household', 'advisor'));
    await q(table('svc_swarming', 'ticket_ref', 'member'));
    await q(table('fin_tax_provision', 'period', 'tax_name'));
    await q(table('fin_electronic_payments', 'payment_ref', 'bank'));
    await q(table('shp_merchandising', 'assortment', 'store_name'));
    await q(table('ins_customer_voice', 'survey', 'audience'));
    await q(table('peo_identity_access', 'person', 'policy'));
    await q(table('mfg_master_planning', 'plan_name', 'horizon'));
    await q(table('sls_partner_commissions', 'partner', 'payout'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_duplicates, crm_account_hierarchy, crm_field_history, crm_wealth,
            svc_swarming, fin_tax_provision, fin_electronic_payments, shp_merchandising,
            ins_customer_voice, peo_identity_access, mfg_master_planning, sls_partner_commissions
          TO zinx_app;
        END IF;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q('DROP TABLE IF EXISTS sls_partner_commissions');
    await q('DROP TABLE IF EXISTS mfg_master_planning');
    await q('DROP TABLE IF EXISTS peo_identity_access');
    await q('DROP TABLE IF EXISTS ins_customer_voice');
    await q('DROP TABLE IF EXISTS shp_merchandising');
    await q('DROP TABLE IF EXISTS fin_electronic_payments');
    await q('DROP TABLE IF EXISTS fin_tax_provision');
    await q('DROP TABLE IF EXISTS svc_swarming');
    await q('DROP TABLE IF EXISTS crm_wealth');
    await q('DROP TABLE IF EXISTS crm_field_history');
    await q('DROP TABLE IF EXISTS crm_account_hierarchy');
    await q('DROP TABLE IF EXISTS crm_duplicates');
  }
}
