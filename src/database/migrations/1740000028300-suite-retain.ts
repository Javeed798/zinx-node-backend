import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Retain desks: bookmarks, audiences, attribution, proposals, renewals,
 * churn watch, contingent workers, managed devices, and scorecards.
 */
export class SuiteRetain1740000028300 implements MigrationInterface {
  name = 'SuiteRetain1740000028300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE wrk_bookmarks (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        url text NOT NULL,
        note text NOT NULL DEFAULT '',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_audiences (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        kind text NOT NULL DEFAULT 'leads',
        size int NOT NULL DEFAULT 0,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_attributions (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        campaign text NOT NULL,
        channel text NOT NULL DEFAULT 'web',
        touches int NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_proposals (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        account text NOT NULL,
        amount int NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_renewals (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        account text NOT NULL,
        amount int NOT NULL DEFAULT 0,
        due_on text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_churn_risks (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        account text NOT NULL,
        reason text NOT NULL DEFAULT '',
        risk text NOT NULL DEFAULT 'medium',
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE peo_contingent_workers (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        vendor text NOT NULL,
        role text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE svc_devices (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        serial text NOT NULL,
        owner text NOT NULL,
        status text NOT NULL DEFAULT 'assigned',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE ins_scorecards (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        metric text NOT NULL,
        target int NOT NULL DEFAULT 0,
        actual int NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'open',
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
            wrk_bookmarks, crm_audiences, crm_attributions, crm_proposals, crm_renewals,
            crm_churn_risks, peo_contingent_workers, svc_devices, ins_scorecards
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_scorecards`);
    await q(`DROP TABLE IF EXISTS svc_devices`);
    await q(`DROP TABLE IF EXISTS peo_contingent_workers`);
    await q(`DROP TABLE IF EXISTS crm_churn_risks`);
    await q(`DROP TABLE IF EXISTS crm_renewals`);
    await q(`DROP TABLE IF EXISTS crm_proposals`);
    await q(`DROP TABLE IF EXISTS crm_attributions`);
    await q(`DROP TABLE IF EXISTS crm_audiences`);
    await q(`DROP TABLE IF EXISTS wrk_bookmarks`);
  }
}
