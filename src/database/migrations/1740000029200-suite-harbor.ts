import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Harbor desks: CRM customer referrals, sales samples, POS discounts, store
 * restock alerts, supply advance notices, manufacturing tooling, service
 * loaners, and work retrospectives.
 */
export class SuiteHarbor1740000029200 implements MigrationInterface {
  name = 'SuiteHarbor1740000029200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_referrals (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        customer text NOT NULL,
        reward text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE sls_samples (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        recipient text NOT NULL,
        item text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE pos_discounts (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        amount text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE store_restock (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        sku text NOT NULL,
        customer text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE scm_asn (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        vendor text NOT NULL,
        arrival_window text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE mfg_tooling (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        tool text NOT NULL,
        work_center text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE svc_loaners (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        customer text NOT NULL,
        unit text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_retrospectives (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        sprint text NOT NULL,
        note text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_referrals, sls_samples, pos_discounts, store_restock,
            scm_asn, mfg_tooling, svc_loaners, wrk_retrospectives
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS wrk_retrospectives`);
    await q(`DROP TABLE IF EXISTS svc_loaners`);
    await q(`DROP TABLE IF EXISTS mfg_tooling`);
    await q(`DROP TABLE IF EXISTS scm_asn`);
    await q(`DROP TABLE IF EXISTS store_restock`);
    await q(`DROP TABLE IF EXISTS pos_discounts`);
    await q(`DROP TABLE IF EXISTS sls_samples`);
    await q(`DROP TABLE IF EXISTS crm_referrals`);
  }
}
