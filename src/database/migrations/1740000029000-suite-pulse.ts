import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Pulse desks: CRM affiliates, service handoffs, POS tips, store wishlists
 * and shipping rules, finance petty cash, work polls, and people availability.
 */
export class SuitePulse1740000029000 implements MigrationInterface {
  name = 'SuitePulse1740000029000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_affiliates (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        code text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE svc_handoffs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        ticket text NOT NULL,
        dest text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE pos_tips (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        receipt text NOT NULL,
        amount text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE store_wishlists (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        email text NOT NULL,
        items text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE store_shipping_rules (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        rule text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE fin_petty_cash (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        float_amount text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_polls (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        question text NOT NULL,
        options text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE peo_availability (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        employee text NOT NULL,
        time_window text NOT NULL DEFAULT '',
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
            crm_affiliates, svc_handoffs, pos_tips, store_wishlists,
            store_shipping_rules, fin_petty_cash, wrk_polls, peo_availability
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS peo_availability`);
    await q(`DROP TABLE IF EXISTS wrk_polls`);
    await q(`DROP TABLE IF EXISTS fin_petty_cash`);
    await q(`DROP TABLE IF EXISTS store_shipping_rules`);
    await q(`DROP TABLE IF EXISTS store_wishlists`);
    await q(`DROP TABLE IF EXISTS pos_tips`);
    await q(`DROP TABLE IF EXISTS svc_handoffs`);
    await q(`DROP TABLE IF EXISTS crm_affiliates`);
  }
}
