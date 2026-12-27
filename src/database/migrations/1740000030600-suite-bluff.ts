import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bluff desks: test automation, patch management, cloud cost, digital risk,
 * SaaS inventory, SSL certificates, vulnerabilities, data quality, and sample data.
 */
export class SuiteBluff1740000030600 implements MigrationInterface {
  name = 'SuiteBluff1740000030600';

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

    await q(table('wrk_test_automation', 'suite', 'target'));
    await q(table('svc_patches', 'asset', 'patch'));
    await q(table('fin_cloud_cost', 'provider', 'amount'));
    await q(table('ins_digital_risk', 'subject', 'score'));
    await q(table('peo_saas_inventory', 'app', 'seats'));
    await q(table('wrk_ssl_certificates', 'domain', 'expiry'));
    await q(table('svc_vulnerabilities', 'asset', 'finding'));
    await q(table('ins_data_quality', 'dataset', 'rule'));
    await q(table('ins_sample_data', 'dataset', 'volume'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            wrk_test_automation, svc_patches, fin_cloud_cost, ins_digital_risk,
            peo_saas_inventory, wrk_ssl_certificates, svc_vulnerabilities,
            ins_data_quality, ins_sample_data
          TO zinx_app;
        END IF;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q('DROP TABLE IF EXISTS ins_sample_data');
    await q('DROP TABLE IF EXISTS ins_data_quality');
    await q('DROP TABLE IF EXISTS svc_vulnerabilities');
    await q('DROP TABLE IF EXISTS wrk_ssl_certificates');
    await q('DROP TABLE IF EXISTS peo_saas_inventory');
    await q('DROP TABLE IF EXISTS ins_digital_risk');
    await q('DROP TABLE IF EXISTS fin_cloud_cost');
    await q('DROP TABLE IF EXISTS svc_patches');
    await q('DROP TABLE IF EXISTS wrk_test_automation');
  }
}
