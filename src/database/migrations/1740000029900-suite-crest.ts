import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Crest desks: CRM testimonials, sales freight claims, service callbacks,
 * POS till comps, store product questions, supply receiving discrepancies,
 * manufacturing first-article inspections, and finance bank fees.
 */
export class SuiteCrest1740000029900 implements MigrationInterface {
  name = 'SuiteCrest1740000029900';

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

    await q(table('crm_testimonials', 'account', 'quote'));
    await q(table('sls_claims', 'shipment', 'carrier'));
    await q(table('svc_callbacks', 'ticket', 'contact'));
    await q(table('pos_comps', 'register', 'receipt'));
    await q(table('store_questions', 'product', 'question'));
    await q(table('scm_discrepancies', 'receipt', 'variance'));
    await q(table('mfg_fai', 'job', 'finding'));
    await q(table('fin_fees', 'account', 'amount'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_testimonials, sls_claims, svc_callbacks, pos_comps,
            store_questions, scm_discrepancies, mfg_fai, fin_fees
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_fees`);
    await q(`DROP TABLE IF EXISTS mfg_fai`);
    await q(`DROP TABLE IF EXISTS scm_discrepancies`);
    await q(`DROP TABLE IF EXISTS store_questions`);
    await q(`DROP TABLE IF EXISTS pos_comps`);
    await q(`DROP TABLE IF EXISTS svc_callbacks`);
    await q(`DROP TABLE IF EXISTS sls_claims`);
    await q(`DROP TABLE IF EXISTS crm_testimonials`);
  }
}
